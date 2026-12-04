# Clearance vault

Test files for chosen players, behind `/clearance`. Players see a classified CEDA document per file
and sign a joke NDA (Form CEDA-7) before the download unlocks. Code: `src/vault.ts`,
`src/routes/vault.ts`, `web/src/routes/Clearance.tsx`, admin screen `web/src/routes/admin/AdminVault.tsx`.

## Who can do what

- **Admins** run it: **Admin > Setup > Vault**. Moderators do not see the screen and every
  `/api/admin/vault` call refuses them.
- **Players** must be signed in and in good standing. They see only files that are on, uploaded,
  not past their withdraw time, and that they are cleared for. Any other file answers exactly like
  a code that does not exist.
- **Cleared** means one of: named on the file's list, a moderator while "Moderators" is ticked, a
  caster while "Casters" is ticked, anyone signed in while "Everyone signed in" is ticked, or an
  admin (always). A new file clears admins only.

## Add a scrim pack and clear eight players

1. **Setup > Vault > New file.** Code, for example `0x686167` (the link becomes
   `/clearance/0x686167`), and the file name players get, for example `test_0x686167.vpk`. Title
   and memo are optional; keep them vague, they are what cleared players read. Optional When,
   Where, and a Withdraw time (the file disappears for players after it). Create.
2. **The file > choose the file > Upload.** The server checks the size cap, hashes it (the SHA-256
   shows on the page and to players) and stores it under a random key. The browser's own name for
   the file is ignored. Upload again later to replace it; the old copy is deleted.
3. **People > Find a player.** Search by name, SteamID or Discord and press **Clear** on each of
   the eight.
4. Tick **On** and **Save**. Send the players `https://riversidepug.com/clearance` (they see every
   file they are cleared for) or the file's own link.

## Check everyone has it before the scrim

Open the file in Setup > Vault. **People** lists everyone named, plus anyone who signed or
downloaded through a switch, with when they signed (and the name they typed) and when they last
downloaded. The line above says how many named players have the **current** file; a download from
before the latest upload is marked **old file**.

## Replacing a file

Upload again on the same entry. Nobody has to sign again. A player whose last download is older
than the new upload sees a **REVISED** stamp on that document ("This material was revised on
<date>. Download it again.") and a **Download revised file** button until they download it again.
A player who never downloaded it sees nothing different. In Setup > Vault, **Have current file**
counts named players whose last download is from the current upload; the People table marks the
rest **old file**.

## Take it away

- Untick **On** (or set a Withdraw time): players lose it at once, nothing is deleted.
- **Remove** a player from the list: they lose it at once, even if they signed.
- **Delete**: the file, its list, signatures and download log are gone at once, and the stored
  object is deleted. If the store refuses (R2 down), the row is still gone, so nobody can reach
  the object; the server log says it was left behind. The audit log keeps that the file existed.

## What is stored

That a player signed a file, the name they typed and when; each download (player, file, time).
Audit rows (`vault_create`, `vault_edit`, `vault_access`, `vault_upload`, `vault_delete`) carry the
file id and counts only, and are written quietly: nothing goes to the Discord admin channel.

## Storage and security notes

- Files go to R2 when the site has R2 configured, otherwise to `data/vault/` beside the database.
  Either way the server streams the bytes after its checks (`GET /api/vault/<code>/download`).
  The R2 bucket has a public domain, so the object key (`vault/` plus 32 random hex characters) is
  never sent to a browser; that is what keeps a file off the open web.
- Upload cap: 1 GB (`VAULT_MAX_BYTES` in `src/vault.ts`).
- Every vault response is `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`; the
  pages are served noindex by `src/seo.ts`. `/clearance` is not in robots.txt, on purpose: that
  file is public and would advertise it.
- Signing is limited to 10 tries a minute and downloads to 30 per 10 minutes, per player.
