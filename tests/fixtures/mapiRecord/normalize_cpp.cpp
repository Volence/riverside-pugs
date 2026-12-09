// Prints l4d-source's C++ reader's decoding of a MAPIREC1 file in the normal form of src/mapiRecord.ts
// (normalizeMapiRecord), less schema_sha256: it prints schema_text and the test hashes it.
//
// Built by tests/mapiRecord.parity.test.ts against a read-only l4d-source checkout:
//   g++ -std=c++17 -O1 -I<src>/src/mapi -I<src>/src/mapi/gen normalize_cpp.cpp <src>/src/mapi/mapi_record_reader.cpp
// Usage: normalize_cpp <file.mapirec>
#include <cinttypes>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "mapi_record_reader.hpp"

namespace {

std::string Json(const std::string& s) {
	std::string o = "\"";
	for (unsigned char c : s) {
		if (c == '"' || c == '\\') {
			o += '\\';
			o += static_cast<char>(c);
		} else if (c < 0x20) {
			char b[8];
			std::snprintf(b, sizeof b, "\\u%04x", c);
			o += b;
		} else {
			o += static_cast<char>(c);
		}
	}
	return o + "\"";
}

std::string Float(double v) {
	if (std::isnan(v))
		return "\"nan\"";
	if (std::isinf(v))
		return v > 0 ? "\"inf\"" : "\"-inf\"";
	char b[40];
	std::snprintf(b, sizeof b, "%.17g", v);
	return b;
}

std::string Value(const mapi::RValue& v) {
	switch (v.kind) {
	case mapi::RValue::kInt: {
		const int64_t safe = (int64_t(1) << 53) - 1;
		if (v.i >= -safe && v.i <= safe)
			return std::to_string(v.i);
		return "\"" + std::to_string(v.i) + "\"";
	}
	case mapi::RValue::kFloat:
		return Float(v.f);
	case mapi::RValue::kStr:
		return Json(v.s);
	case mapi::RValue::kVec:
		return "[" + Float(v.v[0]) + "," + Float(v.v[1]) + "," + Float(v.v[2]) + "]";
	case mapi::RValue::kList: {
		std::string o = "[";
		for (size_t i = 0; i < v.items.size(); ++i)
			o += (i ? "," : "") + Value(v.items[i]);
		return o + "]";
	}
	case mapi::RValue::kStruct: {
		std::string o = "{";
		for (size_t i = 0; i < v.fields.size(); ++i)
			o += (i ? "," : "") + Json(v.fields[i].first) + ":" + Value(v.fields[i].second);
		return o + "}";
	}
	default:
		return "null";
	}
}

}  // namespace

int main(int argc, char** argv) {
	if (argc != 2)
		return 2;
	std::ifstream in(argv[1], std::ios::binary);
	std::vector<uint8_t> data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
	mapi::RFile f;
	std::string err;
	if (!mapi::ReadRecord(data.data(), data.size(), &f, &err)) {
		std::printf("{\"ok\":false,\"error\":%s}\n", Json(err).c_str());
		return 0;
	}
	std::string o = "{\"ok\":true,\"record\":{";
	o += "\"format\":" + std::to_string(f.format);
	o += ",\"size\":" + std::to_string(data.size());
	o += std::string(",\"truncated\":") + (f.truncated ? "true" : "false");
	o += ",\"undecoded\":" + std::to_string(f.undecoded);
	o += std::string(",\"value_budget_hit\":") + (f.value_budget_hit ? "true" : "false");
	o += ",\"warning\":" + Json(f.truncated ? err : std::string());
	o += ",\"schema_text\":" + Json(f.schema);
	o += ",\"frames\":[";
	for (size_t i = 0; i < f.frames.size(); ++i) {
		const mapi::RFrame& fr = f.frames[i];
		std::string hex;
		if (!fr.decoded) {
			char b[3];
			for (size_t k = 0; k < fr.raw.size() && k < 256; ++k) {
				std::snprintf(b, sizeof b, "%02x", fr.raw[k]);
				hex += b;
			}
		}
		o += (i ? "," : "");
		o += "{\"index\":" + std::to_string(i) + ",\"id\":" + std::to_string(fr.id) + ",\"name\":" + Json(fr.name) +
		     ",\"decoded\":" + (fr.decoded ? "true" : "false") + ",\"length\":" + std::to_string(fr.raw.size()) +
		     ",\"value\":" + (fr.decoded ? Value(fr.value) : std::string("null")) + ",\"raw_hex\":" + Json(hex) + "}";
	}
	o += "]}";
	// The reader's own verdict (RFile::completeness, l4d-source order rec1, API 0.8).
	const char* judged = f.completeness == mapi::RFile::kComplete ? "complete" : f.completeness == mapi::RFile::kPartial ? "partial" : "unknown";
	o += std::string(",\"judge\":{\"completeness\":\"") + judged + "\",\"last_tick\":" + std::to_string(f.last_tick) +
	     ",\"end_reason\":" + std::to_string(f.end_reason) + ",\"state\":" + Json(f.State()) + "}}";
	std::puts(o.c_str());
	return 0;
}
