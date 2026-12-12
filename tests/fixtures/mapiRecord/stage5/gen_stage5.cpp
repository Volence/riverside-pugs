// Writes the Stage 5 fixtures of tests/fixtures/mapiRecord/stage5 with the game's own record writer:
// l4d-source src/mapi/mapi_record.hpp (RecordWriter) and the generated src/mapi/gen/mapi_records.hpp (one struct and
// one Write() per record row). tests/mapiStage5.test.ts compiles this file against the read-only l4d-source
// checkout when it is there and requires the output to equal the committed fixtures byte for byte.
//
//   g++ -std=c++17 -I<l4d-source>/src/mapi -I<l4d-source>/src/mapi/gen gen_stage5.cpp -o gen_stage5
//   gen_stage5 <schema text file> <out: all frames> <out: overflow>
//
// The schema text is the writer's kRecordSchema (src/mapi/gen/mapi_tables.cpp), handed in as a file because that
// constant has internal linkage.
//
// Values. Every Stage 5 row is written twice into the first file:
//   pass A  each field is FNV-1a 32 of "<row name>.<field name>" cast to the member's own C++ type (a float member:
//           ((hash % 200001) - 100000) / 8, exact in f32); tick is 1000 + k and seq is k for the k-th row;
//   pass B  each field is the extreme of the member's type: the largest unsigned value, INT32_MIN, -FLT_MAX; tick is
//           2000 + k and seq is 100 + k.
// The member's type comes from the generated header, the field's name from this file, the byte order and the field
// order from Write(): a reader that has a name, a type or the order wrong reads another number.
#include <cfloat>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
#include <type_traits>

#include "mapi_records.hpp"

namespace {

uint32_t Fnv(const char* row, const char* field) {
	uint32_t h = 2166136261u;
	auto eat = [&h](const char* s) {
		for (; *s; ++s) {
			h ^= static_cast<uint8_t>(*s);
			h *= 16777619u;
		}
	};
	eat(row);
	eat(".");
	eat(field);
	return h;
}

template <class T>
void Hash(T& v, const char* row, const char* field) {
	const uint32_t h = Fnv(row, field);
	if constexpr (std::is_floating_point<T>::value)
		v = static_cast<T>((static_cast<int32_t>(h % 200001u) - 100000) / 8.0f);
	else
		v = static_cast<T>(h);
}

template <class T>
void Extreme(T& v) {
	if constexpr (std::is_floating_point<T>::value)
		v = static_cast<T>(-FLT_MAX);
	else if constexpr (std::is_signed<T>::value)
		v = static_cast<T>(INT32_MIN);
	else
		v = static_cast<T>(~static_cast<T>(0));
}

struct File {
	mapi::RecordWriter w;
	uint32_t frames = 0;
	template <class R>
	void Put(const R& r) {
		size_t at = 0;
		uint32_t len = 0;
		mapi::rec::Write(w, r, &at, &len);
		++frames;
	}
	bool Save(const char* path) const {
		std::ofstream out(path, std::ios::binary);
		out.write(reinterpret_cast<const char*>(w.bytes().data()), static_cast<std::streamsize>(w.bytes().size()));
		return static_cast<bool>(out);
	}
};

void Head(File& f, const std::string& schema, const char* matchId) {
	mapi::rec::Schema s;
	s.text = schema;
	f.Put(s);
	mapi::rec::Header h;
	h.format = 1;
	h.api_version = "1.1";
	h.abi_version = 0;
	h.idl_digest = std::string(64, 'a');
	h.build_id = "l4dsrc server.so standalone 142faf0a4c0ffee00000000000000000000000000";
	h.map = "l4d_vs_hospital01_apartment";
	h.match_id = matchId;
	h.profile = 0;
	h.tick_interval = 0.0078125f;
	h.start_tick = 900;
	h.match_name = "pug_4v4";
	h.attempt = 1;
	h.map_ordinal = 1;
	f.Put(h);
}

void Identity(File& f, uint32_t tick, uint32_t player, uint64_t steam, uint8_t team, const char* name) {
	mapi::rec::PlayerIdentity p;
	p.tick = tick;
	p.seq = tick;
	p.player = player;
	p.steamid64 = steam;
	p.bot = steam == 0 ? 1 : 0;
	p.team = team;
	p.character = team == 2 ? 0 : 255;
	p.cause = 1;
	p.name = name;
	f.Put(p);
}

void End(File& f, uint32_t tick, uint8_t reason) {
	mapi::rec::End e;
	e.tick = tick;
	e.seq = tick;
	e.reason = reason;
	e.frames = f.frames;
	f.Put(e);
}

// One Stage 5 row: pass 0 hashes the fields, pass 1 takes the extremes.
#define S5_FIELD(m) if (pass == 0) Hash(r.m, row, #m); else Extreme(r.m);
#define S5_ROW(Type, name, FIELDS)                  \
	{                                               \
		mapi::rec::Type r;                          \
		const char* row = name;                     \
		FIELDS                                      \
		r.tick = (pass == 0 ? 1000u : 2000u) + k;   \
		r.seq = (pass == 0 ? 0u : 100u) + k;        \
		++k;                                        \
		f.Put(r);                                   \
	}

void AllRows(File& f, int pass) {
	uint32_t k = 0;
	S5_ROW(SkillSkeet, "record.skill_skeet", S5_FIELD(shooter) S5_FIELD(hunter) S5_FIELD(weapon) S5_FIELD(shots) S5_FIELD(damage) S5_FIELD(team) S5_FIELD(headshot) S5_FIELD(lagcomp))
	S5_ROW(SkillSkeetHurt, "record.skill_skeet_hurt", S5_FIELD(shooter) S5_FIELD(hunter) S5_FIELD(weapon) S5_FIELD(shots) S5_FIELD(damage) S5_FIELD(team) S5_FIELD(overkill) S5_FIELD(headshot) S5_FIELD(lagcomp))
	S5_ROW(SkillSkeetAssist, "record.skill_skeet_assist", S5_FIELD(hunter) S5_FIELD(helper) S5_FIELD(shooter) S5_FIELD(shots) S5_FIELD(damage))
	S5_ROW(SkillDeadstop, "record.skill_deadstop", S5_FIELD(survivor) S5_FIELD(hunter))
	S5_ROW(SkillSpecialShoved, "record.skill_special_shoved", S5_FIELD(survivor) S5_FIELD(special) S5_FIELD(special_class))
	S5_ROW(SkillBoomerPop, "record.skill_boomer_pop", S5_FIELD(survivor) S5_FIELD(boomer) S5_FIELD(shoves) S5_FIELD(alive_ticks))
	S5_ROW(SkillBoomerPopStop, "record.skill_boomer_pop_stop", S5_FIELD(survivor) S5_FIELD(boomer) S5_FIELD(already_hit) S5_FIELD(vomit_ticks))
	S5_ROW(SkillWitchCrown, "record.skill_witch_crown", S5_FIELD(survivor) S5_FIELD(witch) S5_FIELD(damage))
	S5_ROW(SkillWitchDrawCrown, "record.skill_witch_draw_crown", S5_FIELD(survivor) S5_FIELD(witch) S5_FIELD(final_damage) S5_FIELD(chip))
	S5_ROW(SkillTongueCut, "record.skill_tongue_cut", S5_FIELD(survivor) S5_FIELD(smoker))
	S5_ROW(SkillSmokerSelfClear, "record.skill_smoker_self_clear", S5_FIELD(survivor) S5_FIELD(smoker) S5_FIELD(shove) S5_FIELD(damage))
	S5_ROW(SkillSpecialClear, "record.skill_special_clear", S5_FIELD(clearer) S5_FIELD(pinner) S5_FIELD(victim) S5_FIELD(pinner_class) S5_FIELD(since_pin_ticks) S5_FIELD(since_grab_ticks) S5_FIELD(shove) S5_FIELD(instant))
	S5_ROW(SkillHunterHighPounce, "record.skill_hunter_high_pounce", S5_FIELD(hunter) S5_FIELD(survivor) S5_FIELD(damage) S5_FIELD(calc_damage) S5_FIELD(distance) S5_FIELD(height) S5_FIELD(high))
	S5_ROW(SkillRockSkeeted, "record.skill_rock_skeeted", S5_FIELD(attacker) S5_FIELD(tank) S5_FIELD(melee) S5_FIELD(fold))
	S5_ROW(SkillRockEaten, "record.skill_rock_eaten", S5_FIELD(tank) S5_FIELD(survivor))
	S5_ROW(SkillVomitLanded, "record.skill_vomit_landed", S5_FIELD(boomer) S5_FIELD(survivors) S5_FIELD(start_tick))
	S5_ROW(SkillBhopStreak, "record.skill_bhop_streak", S5_FIELD(survivor) S5_FIELD(streak) S5_FIELD(top_speed) S5_FIELD(start_tick))
	S5_ROW(SkillCarAlarm, "record.skill_car_alarm", S5_FIELD(survivor) S5_FIELD(infected) S5_FIELD(reason) S5_FIELD(car))
	S5_ROW(PlayerRoundStats, "record.player_round_stats", S5_FIELD(player) S5_FIELD(slot) S5_FIELD(team) S5_FIELD(cause) S5_FIELD(special_damage) S5_FIELD(special_kills) S5_FIELD(common_kills) S5_FIELD(tank_damage) S5_FIELD(witch_damage) S5_FIELD(ff_damage) S5_FIELD(ff_taken) S5_FIELD(ff_incaps) S5_FIELD(headshot_kills) S5_FIELD(common_damage_taken) S5_FIELD(special_damage_taken) S5_FIELD(incaps) S5_FIELD(deaths) S5_FIELD(revives_given) S5_FIELD(pounces_eaten) S5_FIELD(dps_eaten) S5_FIELD(boomed_by_vomit) S5_FIELD(boomed_by_proxy) S5_FIELD(skeets) S5_FIELD(team_skeets) S5_FIELD(skeet_assists) S5_FIELD(deadstops) S5_FIELD(boomer_pops) S5_FIELD(clears) S5_FIELD(pinned_ticks) S5_FIELD(damage_as_infected) S5_FIELD(pounces_landed) S5_FIELD(dps_landed) S5_FIELD(boom_attempts) S5_FIELD(boom_successes) S5_FIELD(skeeted) S5_FIELD(deadstopped) S5_FIELD(pin_ticks) S5_FIELD(rocks_landed))
	S5_ROW(RoundStats, "record.round_stats", S5_FIELD(cause) S5_FIELD(players) S5_FIELD(round_ticks) S5_FIELD(special_kills) S5_FIELD(common_kills) S5_FIELD(special_damage) S5_FIELD(tank_damage) S5_FIELD(witch_damage) S5_FIELD(ff_damage) S5_FIELD(damage_as_infected) S5_FIELD(incaps) S5_FIELD(deaths) S5_FIELD(pins))
	S5_ROW(PinStart, "record.pin_start", S5_FIELD(kind) S5_FIELD(attacker) S5_FIELD(victim) S5_FIELD(attacker_class))
	S5_ROW(PinEnd, "record.pin_end", S5_FIELD(kind) S5_FIELD(attacker) S5_FIELD(victim) S5_FIELD(attacker_class) S5_FIELD(reason) S5_FIELD(by) S5_FIELD(start_tick) S5_FIELD(length_ticks) S5_FIELD(choke_ticks))
	S5_ROW(UsercmdWindow, "record.usercmd_window", S5_FIELD(player) S5_FIELD(window_ticks) S5_FIELD(packets) S5_FIELD(cmds) S5_FIELD(cmds_over_budget) S5_FIELD(max_burst) S5_FIELD(longest_stall_ticks) S5_FIELD(dropped) S5_FIELD(fake_loss) S5_FIELD(missed_cmdnums) S5_FIELD(tickcount_off_min) S5_FIELD(tickcount_off_max) S5_FIELD(tickcount_repeats) S5_FIELD(angle_delta_max) S5_FIELD(angle_snaps) S5_FIELD(pitch_out_of_range) S5_FIELD(attack_presses) S5_FIELD(jump_presses) S5_FIELD(ping_ms) S5_FIELD(loss) S5_FIELD(choke) S5_FIELD(lerp_ms) S5_FIELD(jitter_ms) S5_FIELD(flags))
}

}  // namespace

int main(int argc, char** argv) {
	if (argc != 4) {
		std::fprintf(stderr, "usage: gen_stage5 <schema text file> <out: all frames> <out: overflow>\n");
		return 2;
	}
	std::ifstream in(argv[1], std::ios::binary);
	const std::string schema((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
	if (schema.empty()) {
		std::fprintf(stderr, "empty schema text\n");
		return 2;
	}

	// File 1: a closed record with every Stage 5 row twice.
	{
		File f;
		Head(f, schema, "5150");
		Identity(f, 900, 0x00100001u, 76561198000000001ull, 2, "Alice");
		Identity(f, 900, 0x00100002u, 76561198000000002ull, 3, "Bob");
		Identity(f, 900, 0x00100003u, 0, 3, "Hunter");
		mapi::rec::RoundStart rs;
		rs.tick = 950;
		rs.seq = 950;
		rs.half = 0;
		rs.round = 1;
		rs.survivor_slot = 0;
		f.Put(rs);
		AllRows(f, 0);
		AllRows(f, 1);
		mapi::rec::RoundEnd re;
		re.tick = 3000;
		re.seq = 3000;
		re.survivors_made_it = 1;
		f.Put(re);
		End(f, 3001, 1);
		if (!f.Save(argv[2]))
			return 1;
	}

	// File 2: the size limit cut the record in mid round, as Core::Commit and Core::StopRecord write it: frames up
	// to the limit, record.overflow (final 0) where it was reached, nothing after it but record.overflow (final 1)
	// with the totals and record.end. The hold that was open and the round's totals are among the dropped frames.
	{
		File f;
		Head(f, schema, "5151");
		Identity(f, 900, 0x00100001u, 76561198000000001ull, 2, "Alice");
		Identity(f, 900, 0x00100002u, 76561198000000002ull, 3, "Bob");
		mapi::rec::RoundStart rs;
		rs.tick = 950;
		rs.seq = 950;
		rs.half = 0;
		rs.round = 1;
		rs.survivor_slot = 0;
		f.Put(rs);
		mapi::rec::SkillDeadstop d;
		d.tick = 1200;
		d.seq = 1;
		d.survivor = 0x00100001u;
		d.hunter = 0x00100002u;
		f.Put(d);
		mapi::rec::PlayerRoundStats p;
		p.tick = 1300;
		p.seq = 2;
		p.player = 0x00100001u;
		p.slot = 1;
		p.team = 2;
		p.cause = 2;
		p.common_kills = 7;
		p.deadstops = 1;
		f.Put(p);
		mapi::rec::RoundStats t;
		t.tick = 1300;
		t.seq = 3;
		t.cause = 2;
		t.players = 1;
		t.round_ticks = 351;
		t.common_kills = 7;
		f.Put(t);
		mapi::rec::PinStart ps;
		ps.tick = 1400;
		ps.seq = 4;
		ps.kind = 1;
		ps.attacker = 0x00100002u;
		ps.victim = 0x00100001u;
		ps.attacker_class = 3;
		f.Put(ps);
		mapi::rec::Overflow o;
		o.tick = 1401;
		o.seq = 5;
		o.limit = 4096;
		o.dropped_frames = 0;
		o.dropped_bytes = 0;
		o.final = 0;
		f.Put(o);
		o.tick = 2000;
		o.seq = 6;
		o.dropped_frames = 37;
		o.dropped_bytes = 1554;
		o.final = 1;
		f.Put(o);
		End(f, 2000, 3);
		if (!f.Save(argv[3]))
			return 1;
	}
	return 0;
}
