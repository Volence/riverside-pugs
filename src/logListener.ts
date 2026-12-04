import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import { parseLogDatagram, readLogAuthTrailer, type LogAuthTrailer, type LogEvent } from './logParse.js';

/**
 * Binds a UDP socket for srcds `logaddress` traffic. Datagrams are parsed and,
 * if their token is registered, handed to the callback. Two things may arrive
 * without a registered token, and both are admitted by the sender's address
 * instead: the in-game match-create burst, and the token-less lines
 * (`L4DC SIGNON_DROP`, "entered the game"), which can only ever produce a hint.
 * Everything else is dropped, because the stream is untrusted and lossy by design.
 *
 * An address is what a spoofer forges, so a server that has been given a log
 * secret also signs its lines, and setAuthenticator is where that is checked.
 */
/** The only line kinds a not-yet-registered token may carry. These are the
 *  in-game `!load_4v4p` burst, whose token the plugin generates and we
 *  therefore cannot have registered in advance. Everything else stays
 *  token-gated: a spoofed MATCH_END or MAP_RESULT must never be able to invent
 *  a score. */
const SELF_START_KINDS = new Set(['match_create', 'match_roster', 'match_create_end']);

/** Requested SO_RCVBUF for the log socket: room for tens of thousands of lines,
 *  so a burst arriving while node is busy waits instead of being dropped. */
export const LOG_RECV_BUFFER_BYTES = 16 * 1024 * 1024;

/** What the listener knows about a datagram beyond the address it came from. */
export interface LogMeta {
  /** The sender's UDP port. srcds sends from its game socket, so this is what
   *  tells two servers on one machine apart (resolveServerBySource). */
  port: number;
  /** The server whose secret signed this line, when one did and the line was
   *  not a replay; null otherwise. Better than address and port when present:
   *  see src/logAuth.ts. */
  serverId: number | null;
}

/** Decides whether a parsed datagram may go any further, from its signature.
 *  Injected (src/logAuth.ts does the work) so the listener stays free of the
 *  database. Absent, everything is accepted, which is how it always was. */
export type LogAuthenticator = (
  input: { ev: LogEvent; trailer: LogAuthTrailer | null; address: string; port: number },
) => { accept: boolean; serverId: number | null };

/** Decides from the sender alone whether a datagram is dropped unread. */
export type DropGate = (address: string, port: number) => boolean;

export class LogListener {
  private sock: dgram.Socket | null = null;
  private tokens = new Set<string>();
  private matchCreateSources = new Set<string>();
  private matchCreateCheck: ((address: string) => boolean) | null = null;
  private authenticate: LogAuthenticator | null = null;
  private dropGate: DropGate | null = null;

  /** `source` is the datagram's sender address, which self-started matches use
   *  to tell which game server they are on; `meta` carries the rest. */
  constructor(private onEvent: (ev: LogEvent, source: string, meta: LogMeta) => void) {}

  /** The receive buffer the kernel actually granted, in bytes (Linux reports
   *  double what was asked, its bookkeeping included); 0 before listen. */
  recvBufferBytes = 0;

  listen(port: number, address = '0.0.0.0', recvBufferSize = LOG_RECV_BUFFER_BYTES): Promise<number> {
    return new Promise((resolve, reject) => {
      // The kernel default (208 KB on Dallas) held about 150 datagrams. One
      // map change sends ~600 lines in a second, and a round end ~80, while
      // node may be busy for a moment; on 2026-11-12 the socket had dropped
      // 874 lines in under seven hours, one of them match 1143's MATCH_END.
      // The kernel caps the request at net.core.rmem_max, so the box must
      // allow it too (deploy/pug: /etc/sysctl.d/60-pug-log-udp.conf).
      const sock = dgram.createSocket({ type: 'udp4', recvBufferSize });
      this.sock = sock;
      sock.on('error', reject);
      sock.on('message', (msg, rinfo) => {
        // A test realm's datagrams stop here, before they are even parsed:
        // nothing a playtest box sends may reach a handler, the verifier or
        // the admin feed (src/testRealm.ts). Guarded, so a database error in
        // the gate cannot take down the listener that also carries match_end.
        if (this.dropGate) {
          let drop = false;
          try { drop = this.dropGate(rinfo.address, rinfo.port); } catch (err) {
            console.error('[logListener] drop gate failed:', err);
          }
          if (drop) return;
        }
        const ev = parseLogDatagram(msg);
        if (!ev) return;
        // The signature first, and IN ADDITION to the gates below, never
        // instead of them: a line has to pass both. In enforce mode this is
        // where an unsigned, badly signed or replayed line stops.
        const verdict = this.authenticate?.({
          ev, trailer: readLogAuthTrailer(msg), address: rinfo.address, port: rinfo.port,
        }) ?? { accept: true, serverId: null };
        if (!verdict.accept) return;
        const meta: LogMeta = { port: rinfo.port, serverId: verdict.serverId };
        // Both address-pinned paths below ask the same question: is this
        // datagram from a game server we know? UDP source addresses are
        // trivially spoofable off-path but not from the open internet against
        // a feed port the firewall does not open.
        const fromGameServer = (): boolean =>
          this.matchCreateSources.has(rinfo.address) || this.matchCreateCheck?.(rinfo.address) === true;
        // Token-less lines (the consistency plugin's SIGNON_DROP and the
        // engine's "entered the game") have no token to gate on, so the
        // sender's address is the ONLY gate. Checked first and returned from
        // unconditionally: nothing below may ever see an event without a token.
        if (ev.kind === 'signon_drop' || ev.kind === 'entered' || ev.kind === 'player_net'
            || ev.kind === 'input_burst' || ev.kind === 'input_cap' || ev.kind === 'input_stall' || ev.kind === 'si_kill' || ev.kind === 'lilac_flag'
            || ev.kind === 'cvar_flag' || ev.kind === 'spray_exploit' || ev.kind === 'say' || ev.kind === 'name' || ev.kind === 'sourcetv'
            || ev.kind === 'call' || ev.kind === 'staff_in' || ev.kind === 'staff_sent' || ev.kind === 'side'
            || ev.kind === 'booking_cmd' || ev.kind === 'look' || ev.kind === 'requeue') {
          if (fromGameServer()) this.onEvent(ev, rinfo.address, meta);
          return;
        }
        if (this.tokens.has(ev.token)) return this.onEvent(ev, rinfo.address, meta);
        // Plan T3c: when the plugin drops an ended match (the next game's
        // sm_pug_match, a teardown) it lifts the staff freeze and says so
        // with that match's token, which was unregistered when the game
        // ended. Only that one line, only from a game server: it can clear
        // a freeze and never set one (the series engine also checks the
        // token is a tournament game's).
        if (ev.kind === 'admin_pause' && !ev.on && ev.cause === 'reset' && fromGameServer()) {
          return this.onEvent(ev, rinfo.address, meta);
        }
        // MATCH_CREATE is the first line that can cause database writes.
        // Admission is therefore pinned to the configured game server's address.
        if (SELF_START_KINDS.has(ev.kind) && fromGameServer()) {
          return this.onEvent(ev, rinfo.address, meta);
        }
      });
      sock.bind(port, address, () => {
        try { this.recvBufferBytes = sock.getRecvBufferSize(); } catch { /* unknown */ }
        if (this.recvBufferBytes > 0 && this.recvBufferBytes < recvBufferSize) {
          console.warn(
            `[logListener] asked for a ${recvBufferSize}-byte receive buffer and got ${this.recvBufferBytes}: ` +
            'raise net.core.rmem_max on this box, or bursts of log lines will be dropped',
          );
        }
        resolve((sock.address() as AddressInfo).port);
      });
    });
  }

  register(token: string): void { this.tokens.add(token); }
  unregister(token: string): void { this.tokens.delete(token); }

  /** Hold every datagram to this before anything else sees it. */
  setAuthenticator(fn: LogAuthenticator): void { this.authenticate = fn; }

  /** Asked first, before parsing and before the authenticator: true drops the
   *  datagram outright. Used for test realm servers (src/testRealm.ts). */
  setDropGate(fn: DropGate): void { this.dropGate = fn; }

  /** Permit the in-game match-create burst from this source address. Call once
   *  per known game server. Without it, self-started matches are ignored. */
  allowMatchCreateFrom(address: string): void { this.matchCreateSources.add(address); }

  /** Also admit sources this predicate accepts, checked per datagram, so a game
   *  server added to the database later is admitted without a restart. */
  allowMatchCreateWhen(check: (address: string) => boolean): void { this.matchCreateCheck = check; }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.sock) return resolve();
      this.sock.close(() => resolve());
      this.sock = null;
    });
  }
}
