import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeStruct, applyPacking, CCodeGenerator, examples, packingSyntaxesFor, resolvePlatform } from "@sp/core";
import type { PackingSyntax, PlatformSelection } from "@sp/core";
import { hasTool, msvc, MSVC_MISSING, readCoffSymbols, tool, vcvarsall } from "./support/compilers";
import { References, useReferences } from "./support/references";
import type { Answer } from "./support/references";

/**
 * Ground truth on every target: each case (the bit-field, enum and pointer cases below, and every C
 * example) is compiled for every target whose compiler is installed, and the size, alignment,
 * offsetof of each plain member and the first bit and width of each bit-field are read back from
 * the object file. Nothing is run, so cross compilers work.
 *
 * Each case is its own translation unit, compiled in one shell call per target. It contributes a
 * byte array of its sizes and offsets, and one constant per bit-field with
 * only that field set to all ones: the bits that come out set are the field's. Bits are numbered
 * in memory order: from the least significant bit of each byte, or from the most significant on
 * the big-endian targets (PowerPC, MIPS32 big-endian).
 *
 * The GCC-family compilers and SDCC are looked up on the PATH, or inside WSL when the tests run on
 * Windows; MSVC is found with vswhere on Windows, and its object files are read directly. A
 * target whose compiler is missing is checked against its recorded answers (tests/references/c.json,
 * see ./support/references.ts), or fails when SP_REQUIRE_COMPILERS is set (as in CI), except MSVC,
 * which only SP_REQUIRE_MSVC requires. On Ubuntu:
 *   apt install --no-install-recommends gcc-i686-linux-gnu gcc-arm-linux-gnueabihf \
 *     gcc-aarch64-linux-gnu gcc-riscv64-linux-gnu gcc-mipsel-linux-gnu gcc-arm-none-eabi \
 *     gcc-powerpc-linux-gnu gcc-mips-linux-gnu gcc-riscv64-unknown-elf gcc-avr avr-libc sdcc
 * The Windows targets model MSVC and are checked against it, not against MinGW, whose GCC lays
 * out some bit-field unions and alignment requests under #pragma pack differently.
 */
const requireCompilers = Boolean(process.env.SP_REQUIRE_COMPILERS);
const requireMsvc = Boolean(process.env.SP_REQUIRE_MSVC);

interface Target {
  name: string;
  selection: PlatformSelection;
  /** A GCC-family driver or `sdcc`, or MSVC for `msvc`'s architecture. */
  cc: string;
  flags: string[];
  msvc?: "x64" | "x86";
}

const TARGETS: Target[] = [
  { name: "x86-64 Linux (gcc)", selection: { target: "intel-x64-amd", dataModel: "LP64", os: "linux" }, cc: "gcc", flags: [] },
  { name: "i386 Linux (gcc)", selection: { target: "intel-x86", dataModel: "ILP32", os: "linux" }, cc: "i686-linux-gnu-gcc", flags: [] },
  { name: "ARM32 Linux (gcc)", selection: { target: "arm32", dataModel: "ILP32", os: "linux" }, cc: "arm-linux-gnueabihf-gcc", flags: [] },
  { name: "ARM32 bare metal (arm-none-eabi)", selection: { target: "arm32", dataModel: "ILP32", os: "none" }, cc: "arm-none-eabi-gcc", flags: ["-mcpu=cortex-m4", "-mthumb"] },
  { name: "ARM64 Linux (gcc)", selection: { target: "arm64", dataModel: "LP64", os: "linux" }, cc: "aarch64-linux-gnu-gcc", flags: [] },
  { name: "RISC-V 32 Linux (gcc)", selection: { target: "riscv32", dataModel: "ILP32", os: "linux" }, cc: "riscv64-linux-gnu-gcc", flags: ["-march=rv32gc", "-mabi=ilp32d"] },
  { name: "RISC-V 32 bare metal (gcc)", selection: { target: "riscv32", dataModel: "ILP32", os: "none" }, cc: "riscv64-unknown-elf-gcc", flags: ["-march=rv32imac", "-mabi=ilp32"] },
  { name: "RISC-V 64 Linux (gcc)", selection: { target: "riscv64", dataModel: "LP64", os: "linux" }, cc: "riscv64-linux-gnu-gcc", flags: [] },
  { name: "RISC-V 64 bare metal (gcc)", selection: { target: "riscv64", dataModel: "LP64", os: "none" }, cc: "riscv64-unknown-elf-gcc", flags: ["-march=rv64imac", "-mabi=lp64"] },
  { name: "AVR, XC8 model (avr-gcc)", selection: { target: "microchip-8bit", dataModel: "XC8", os: "none" }, cc: "avr-gcc", flags: ["-mmcu=atmega328p"] },
  { name: "PIC32 MIPS, XC32 model (mipsel gcc)", selection: { target: "microchip-32bit", dataModel: "XC32", os: "none" }, cc: "mipsel-linux-gnu-gcc", flags: ["-mno-abicalls", "-fno-pic"] },
  { name: "PowerPC 32 Linux, big-endian (gcc)", selection: { target: "powerpc32", dataModel: "ILP32", os: "linux" }, cc: "powerpc-linux-gnu-gcc", flags: [] },
  { name: "MIPS32 Linux, big-endian (gcc)", selection: { target: "mips32-be", dataModel: "ILP32", os: "linux" }, cc: "mips-linux-gnu-gcc", flags: [] },
  { name: "MIPS32 bare metal, big-endian (gcc)", selection: { target: "mips32-be", dataModel: "ILP32", os: "none" }, cc: "mips-linux-gnu-gcc", flags: ["-mno-abicalls", "-fno-pic"] },
  { name: "8051 (SDCC)", selection: { target: "8051-8bit", dataModel: "SDCC", os: "none" }, cc: "sdcc", flags: ["-mmcs51", "--std-c11"] },
  { name: "x86-64 Windows (MSVC)", selection: { target: "intel-x64-amd", dataModel: "LLP64", os: "windows" }, cc: "cl", flags: ["/std:c11"], msvc: "x64" },
  { name: "i386 Windows (MSVC)", selection: { target: "intel-x86", dataModel: "ILP32", os: "windows" }, cc: "cl", flags: ["/std:c11"], msvc: "x86" },
];

/** Cases name their types S, T and E; each gets a unique suffix in the generated file. */
const CASES: Record<string, string> = {
  // The data model each target's bit-fields are built on. Each member follows a char, so its
  // offset is its alignment rounded up from 1; sizes come from the differences.
  "scalar types":
    "struct S { char c0; short s; char c1; int i; char c2; long l; char c3; long long ll; char c4; float f; char c5; double d; char c6; void *p; char c7; _Bool b; };",
  "fields share a unit": "struct S { unsigned a:3, b:5, c:1, d:7; unsigned short e; char f; };",
  "char then int field": "struct S { char a; int b:4; char c; };",
  "field crossing its unit": "struct S { char a; int b:30; };",
  "different types share bits": "struct S { char a:3; int b:4; short c:9; char d; };",
  "short crossing": "struct S { char a; short b:9; char c; };",
  "char fields": "struct S { char a:7; char b:2; char c; };",
  "wide types after char": "struct S { char a:4; short b:12; char c:4; };",
  "long long field": "struct S { char a; long long b:40; char c; };",
  "int then long long field": "struct S { int a:20; long long b:40; };",
  "int and long": "struct S { int a:3; long b:4; char c; };",
  "int and unsigned": "struct S { int a:3; unsigned b:4; char c; };",
  "bool and char": "struct S { _Bool a:1; char b:3; char c; };",
  "bool fields then int": "struct S { _Bool a:1; _Bool b:1; char c; int d:2; };",
  "enum field": "enum E { E_A, E_B }; struct S { char a; enum E e:2; char c; };",
  "enum and int": "enum E { E_C }; struct S { enum E a:2; int b:3; char c; };",
  "zero-width after plain": "struct S { char a; int :0; char b; };",
  "zero-width between fields": "struct S { char a:3; int :0; char b:2; };",
  "zero-width char": "struct S { int a:3; char :0; char b; };",
  "zero-width same type": "struct S { char a:3; char :0; char b:2; };",
  "zero-width char then int": "struct S { char a:3; char :0; int b:4; };",
  "zero-width after int": "struct S { int a; int :0; char b:2; };",
  "zero-width first": "struct S { int :0; char a; };",
  "zero-width long long": "struct S { char a:1; long long :0; char b; };",
  "unnamed field": "struct S { char a; int :4; char b; };",
  "unnamed field last": "struct S { char a; int :4; };",
  "only char fields": "struct S { unsigned char a:3; unsigned char b:6; };",
  "only one field": "struct S { unsigned a:3; };",
  "short field last": "struct S { int a; short b:3; };",
  "int after field": "struct S { unsigned a:1; int b; };",
  "double after field": "struct S { unsigned a:9; double d; };",
  "struct after field": "struct T { char x; }; struct S { unsigned a:12; struct T t; char c; };",
  "packed struct": "struct __attribute__((packed)) S { char a:7; int b:30; char c; };",
  "packed struct, char then field": "struct __attribute__((packed)) S { char a; int b:4; char c; };",
  "packed struct, zero-width": "struct __attribute__((packed)) S { char a:3; int :0; char b; };",
  "packed struct, long long": "struct __attribute__((packed)) S { char a; long long b:60; };",
  "packed field": "struct S { char a:7; int b:30 __attribute__((packed)); char c; };",
  "pragma pack 1": "#pragma pack(push, 1)\nstruct S { char a:7; int b:30; char c; };\n#pragma pack(pop)",
  "pragma pack 1, zero-width": "#pragma pack(push, 1)\nstruct S { char a:3; int :0; char b; };\n#pragma pack(pop)",
  "pragma pack 2": "#pragma pack(push, 2)\nstruct S { char a:7; int b:30; char c; };\n#pragma pack(pop)",
  "pragma pack 2, two fields": "#pragma pack(push, 2)\nstruct S { char a; int b:20; int c:20; char d; };\n#pragma pack(pop)",
  "pragma pack 4": "#pragma pack(push, 4)\nstruct S { char a:7; int b:30; char c; };\n#pragma pack(pop)",
  "pragma pack 4, long long": "#pragma pack(push, 4)\nstruct S { char a; long long b:40; char c; };\n#pragma pack(pop)",
  "pragma pack 8": "#pragma pack(push, 8)\nstruct S { char a; int b:30; };\n#pragma pack(pop)",
  "aligned field": "struct S { char a; int b:4 __attribute__((aligned(8))); char c; };",
  // The same with long, which is at least 32 bits everywhere, for the 16-bit-int targets.
  "packed struct, long field": "struct __attribute__((packed)) S { char a:7; long b:30; char c; };",
  "pragma pack 1, long field": "#pragma pack(push, 1)\nstruct S { char a:7; long b:30; char c; };\n#pragma pack(pop)",
  "pragma pack 2, long field": "#pragma pack(push, 2)\nstruct S { char a:7; long b:30; char c; };\n#pragma pack(pop)",
  "long field crossing": "struct S { char a; long b:30; };",
  "union of small fields": "union S { char a; int b:12; long c:3; };",
  "fields crossing bytes": "struct S { unsigned a:6; unsigned b:4; unsigned c:6; };",
  "field after 12 bits": "struct S { unsigned a:12; unsigned b:6; };",
  "field over two bytes": "struct S { unsigned a:3; unsigned b:13; char c; };",
  "char fields overflowing": "struct S { unsigned char a:5; unsigned char b:5; };",
  "packed struct, zero-width after plain": "struct __attribute__((packed)) S { char a; int :0; char b; };",
  "packed zero-width field": "struct S { char a:3; int :0 __attribute__((packed)); char b; };",
  "pragma pack 2 and packed, zero-width": "#pragma pack(push, 2)\nstruct __attribute__((packed)) S { char a:3; int :0; char b; };\n#pragma pack(pop)",
  "pragma pack 2, zero-width": "#pragma pack(push, 2)\nstruct S { char a:3; int :0; char b; };\n#pragma pack(pop)",
  "union of fields": "union S { char a; int b:20; long long c:3; };",
  "union with unnamed field": "union S { char a; int :4; };",
  // Enum sizes where the values need more than a byte, or are negative.
  "enum above 255": "enum E { E_LO, E_HI = 300 }; struct S { char a; enum E e; char c; };",
  "enum above 65535": "enum E { E_HUGE = 70000 }; struct S { char a; enum E e; char c; };",
  "negative enum": "enum E { E_NEG = -1, E_POS = 1 }; struct S { char a; enum E e; char c; };",
  "negative enum below -128": "enum E { E_NEG = -200 }; struct S { char a; enum E e; char c; };",
  // Function pointers, which some targets size apart from data pointers.
  "function pointers": "struct S { char a; void (*f)(void); char b; void (**pf)(void); char c; int *p; char d; };",
  "typedef'd function pointers": "typedef void (*cb_t)(int); struct S { char a; cb_t cbs[2]; char b; cb_t *pcb; char c; };",
  // Alignment requests, which packing may or may not lower: each also runs packed both ways.
  "aligned member": "struct S { char a; int b __attribute__((aligned(8))); char c; };",
  "_Alignas member": "struct S { char a; _Alignas(8) char b; char c; };",
  "aligned struct": "struct S { char a; int b; } __attribute__((aligned(16)));",
  "aligned typedef member": "typedef int aint __attribute__((aligned(8))); struct S { char a; aint b; char c; };",
  "under-aligned typedef member": "typedef int i2 __attribute__((aligned(2))); struct S { char a; i2 b; char c; };",
  "aligned typedef array": "typedef short as8 __attribute__((aligned(8))); struct S { char a; as8 b[2]; char c; };",
  "aligned typedef of a struct": "struct T { char x; }; typedef struct T T8 __attribute__((aligned(8))); struct S { char a; T8 t; char c; };",
  "pragma pack 2, aligned member": "#pragma pack(push, 2)\nstruct S { char a; int b __attribute__((aligned(8))); char c; };\n#pragma pack(pop)",
  "pragma pack 4, no bit-fields": "#pragma pack(push, 4)\nstruct S { char a; int b; double c; };\n#pragma pack(pop)",
  "pragma pack 2, nested struct": "struct T { char x; int y; };\n#pragma pack(push, 2)\nstruct S { char a; struct T t; double d; };\n#pragma pack(pop)",
  "typedef'd array of pointers": "typedef int *A3[3]; struct S { char c; A3 p; char d; };",
  // A requested alignment above the target's largest carries over to a struct that contains it.
  "nested struct aligned beyond the target": "struct A { int a; } __attribute__((aligned(16))); struct S { char c; struct A a; };",
  "nested _Alignas beyond the target": "struct A { _Alignas(16) char x; }; struct S { char c; struct A a; };",
  // MSVC's own alignment requests, which #pragma pack does not lower there (GCC rejects __declspec).
  "declspec align member": "struct S { char a; __declspec(align(8)) char b; char c; };",
  "declspec align member under pragma pack 1": "#pragma pack(push, 1)\nstruct S { char a; __declspec(align(8)) char b; char c; };\n#pragma pack(pop)",
  "declspec align typedef under pragma pack 1": "typedef __declspec(align(8)) int a8;\n#pragma pack(push, 1)\nstruct S { char a; a8 b; char c; };\n#pragma pack(pop)",
  "declspec align struct under pragma pack 2": "#pragma pack(push, 2)\nstruct __declspec(align(8)) S { char a; int b; };\n#pragma pack(pop)",
  "union of bit-fields under pragma pack 2": "#pragma pack(push, 2)\nunion S { char a; long long b : 40; };\n#pragma pack(pop)",
  "alignas of a struct": "struct T { char c; double d; }; struct S { char a; _Alignas(struct T) char b; char c; };",
  // Constant expressions that need the target's types: each size below differs between targets.
  "sizeof in array sizes":
    "struct T { char c; long l; }; struct S { char pad[64 - sizeof(struct T)]; char a[sizeof(long)]; char b[sizeof(void *)]; char d[sizeof(double)]; short e; };",
  "_Alignof in array sizes": "struct S { char a[_Alignof(long long)]; char b[_Alignof(double)]; char c[_Alignof(void *)]; int d; };",
  "__alignof__ in array sizes":
    "struct T { double d; }; struct S { char a[__alignof__(long long)]; char b[__alignof__(double)]; char c[__alignof__(int64_t)]; char d[__alignof__(double[2])]; char e[__alignof__(struct T)]; int f; };",
  "__alignof__ of complex types":
    "struct S { char a[__alignof__(double _Complex)]; char b[__alignof__(long double _Complex)]; char c[_Alignof(double _Complex)]; char d[__alignof__(float _Complex)]; char z; };",
  // Short type names without their typedefs, which the program declares (CCodeGenerator), in
  // members, sizeof, _Alignof, casts, and a parameter list only (float32, u16).
  "short type names":
    "struct S { char a; u8 b; i16 c; u32 d; i64 e; char f; u64 g; f32 h; char i; f64 j; float64 k; i8 l; i32 m; void (*cb)(float32, u16 *); char p[sizeof(u64)]; char q[_Alignof(i64)]; char r[(u8)-1 == 255 ? 1 : 2]; char s[(i8)-1 < 0 ? 1 : 2]; char t[(int)(f64)2.5]; char z; };",
  "short type names in __alignof__": "struct S { char a[__alignof__(u64)]; char b[__alignof__(f64)]; char c[__alignof__(i64[2])]; char d[__alignof__(u8)]; char z; };",
  // A name the source declares is not the short type name.
  "enum constant named like a short type name": "enum { u8 = 3 }; struct S { char a[u8]; char b[sizeof(u8)]; char z; };",
  "typedef named like a short type name": "typedef unsigned char u64; struct S { char a; u64 b; char c[sizeof(u64)]; char z; };",
  // A C tag is no type name, so u16 is still the short type name.
  "struct tag named like a short type name": "struct u16 { char c[3]; }; struct S { u16 a; struct u16 b; char c[sizeof(u16)]; char z; };",
  "offsetof in array sizes":
    "struct T { char a; int b; short c[3]; union { long i; char u[6]; }; }; struct S { char x[offsetof(struct T, c[2])]; char y[offsetof(struct T, u[3])]; char z; };",
  "member address idioms":
    "struct T { char a; long b[3]; }; struct S { char x[sizeof(((struct T *)0)->b)]; char y[(int)(unsigned long)&((struct T *)0)->b[1]]; char z; };",
  "casts in array sizes": "struct S { char a[(unsigned char)300]; char b[(short)70000 > 0 ? 1 : 2]; char c[(_Bool)7]; int d; };",
  "sizeof in a bit-field width": "struct S { unsigned a : sizeof(short) * 4; unsigned b : 3; char c; };",
  "enum value from sizeof": "struct T { char c; int i; }; enum E { E_SIZE = sizeof(struct T) * 100 }; struct S { char a; enum E e; char b; };",
  "static assertion": "_Static_assert(sizeof(long) >= 4, \"long has 32 bits\"); struct S { char a; long b; };",
  // Function-like macros, as headers use them.
  "function-like macros":
    "#define FIELD(t, n) t n;\n#define PAD(n) unsigned char pad_##n[n];\nstruct S { FIELD(char, a) PAD(3) FIELD(int, b) PAD(5) FIELD(long, c) };",
  "macro with sizeof":
    "#define ROUND_UP(x, a) (((x) + (a) - 1) / (a) * (a))\nstruct T { char a; short b; char c; };\nstruct S { char raw[ROUND_UP(sizeof(struct T), 8)]; long tail; };",
  "variadic macro": "#define DECL(type, ...) type __VA_ARGS__;\nstruct S { DECL(char, a, b, c) DECL(int, d) DECL(short, e) };",
  // Each use of a macro takes the definition in effect where it is.
  "macro redefined between uses": "#define N 2\nstruct A { char a[N]; };\n#undef N\n#define N 5\nstruct S { struct A x; char b[N]; char z; };",
  "macro name reused as an enum constant": "#define N 3\nstruct T { char t[N]; };\n#undef N\nenum { N = 7 };\nstruct S { struct T t; char a[N]; char z; };",
  // Lines are spliced before comments go, and without a space.
  "line splice inside a number": "#define N 1\\\n2\nstruct S { char a[N]; char z; };",
  "comment across lines in a macro": "#define N 4 /* one\n two */ + 1\nstruct S { char a[N]; char z; };",
  "line comment continued by a backslash": "#define N 2\n// note \\\nstruct X { char q[99]; };\nstruct S { char a[N]; char z; };",
  // C's integer types in constant expressions: each constant's type, promotions and conversions,
  // unsigned wrap-around, 64-bit values, size_t from sizeof; SDCC compares by value.
  "integer conversions in array sizes":
    "struct S { char a[(sizeof(int) - 8) > 0 ? 1 : 2]; char b[-1u > 0 ? 1 : 2]; char c[(-8 / 2u) > 100 ? 1 : 2]; char d[0xFFFFFFFFu + 1u == 0 ? 1 : 2]; char e[0xFFFFFFFF > -1 ? 1 : 2]; char f[(int)((0x80000000 | 1) >> 28)]; char g[(int)(~0ULL >> 62)]; char h[(int)(((1ULL << 40) ^ (1ULL << 33)) >> 33)]; char i[(int)(0x7fffffffffffffffLL - 0x7ffffffffffffff0LL)]; char z; };",
  "32-bit unsigned arithmetic": "struct S { char a[(1u << 31) * 2u == 0 ? 1 : 2]; char b[(int)(~0u >> 30) + 1]; char c[65535 > -1 ? 1 : 2]; char z; };",
  "#if arithmetic in intmax_t":
    "#if -1 > 0u\n#define A 1\n#else\n#define A 2\n#endif\n#if (0x80000000 | 0) > 0\n#define B 1\n#else\n#define B 2\n#endif\n#if '\\377' < 0\n#define C 1\n#else\n#define C 2\n#endif\n#if 0 && (1 / 0)\n#endif\n#if 1 || (1 / 0)\n#define D 3\n#endif\nstruct S { char a[A]; char b[B]; char c[C]; char d[D]; char z; };",
  "character and string constants":
    "#define STR \"hello\"\nstruct S { char a['\\377' < 0 ? 1 : 2]; char b[sizeof 'a']; char c[sizeof(1L)]; char d[sizeof(\"abc\")]; char e[sizeof STR]; char f[('ab' & 0xFF) - 96]; char z; };",
  "floating constants under casts": "struct S { char a[(int)2.9]; char b[1e1 > 5 ? 1 : 2]; char c[(int)(2.5 * 2)]; char d[(int)-2.5 + 4]; char e[(int)0x1p3]; char z; };",
  "operands that are not evaluated": "struct S { char a[1 ? 2 : 1 / 0]; char b[0 && 1 / 0 ? 3 : 2]; char c[1 || 1 / 0 ? 1 : 2]; char d[sizeof(1 / 0)]; char z; };",
  "enumerator that overflows int": "enum E { E_BIG = 0x7fffffff + 1 }; struct S { char a; enum E e; char c; };",
  "enumerator beyond int": "enum E { E_A = 70000 }; struct S { char a[E_A - 70001 < 0 ? 1 : 2]; enum E e; char c; };",
  "wchar_t member": "struct S { char a; wchar_t w; char b[(wchar_t)-1 < 0 ? 1 : 2]; };",
  // Alignment requests: on a pointer typedef, without an argument, and several on one member.
  "aligned pointer typedef": "typedef int *IP __attribute__((aligned(32))); struct S { char a; IP p; };",
  "aligned function pointer typedef": "typedef void (*FP)(void) __attribute__((aligned(16))); struct S { char a; FP f; };",
  "pointer to an aligned typedef": "typedef int I8 __attribute__((aligned(8))); struct S { char a; I8 *p; };",
  "declspec-aligned pointer typedef": "typedef __declspec(align(32)) int *IP; struct S { char a; IP p; };",
  "aligned without an argument": "typedef int AI __attribute__((aligned)); struct S { char a; char b __attribute__((aligned)); AI c; };",
  "several _Alignas": "struct S { char a; _Alignas(2) _Alignas(8) _Alignas(4) char b; char c; };",
  "several aligned attributes": "struct S { char a; char b __attribute__((aligned(8), aligned(2))); char c __attribute__((aligned(2))) __attribute__((aligned(4))); };",
  "_Alignas and an aligned attribute": "struct S { char a; _Alignas(8) char b __attribute__((aligned(2))); char c; };",
  "several __declspec(align)": "struct S { char a; __declspec(align(8)) __declspec(align(2)) char b; char c; };",
  "_Alignas and __declspec(align)": "struct S { char a; _Alignas(4) __declspec(align(16)) char b; };",
  // #pragma pack changed inside a record: GCC packs the record as the pack where it ends says,
  // MSVC each member as the pack where it is declared.
  "pragma pack set inside a struct": "struct S { char a;\n#pragma pack(1)\n int b; char c; };\n#pragma pack()",
  "pragma pack set after the members": "struct S { char a; int b;\n#pragma pack(1)\n char c; };\n#pragma pack()",
  "pragma pack reset inside a struct": "#pragma pack(1)\nstruct S { char a; int b;\n#pragma pack()\n char c; int d; };",
  "pragma pack pushed and popped inside a struct": "struct S { char a;\n#pragma pack(push, 2)\n int b; char c;\n#pragma pack(pop)\n};",
  "pragma pack inside a nested struct": "struct S { char a;\n struct T { char x;\n#pragma pack(1)\n int y; } t;\n int b; };\n#pragma pack()",
  "struct packed mid-way as a member": "struct T { char a; int b;\n#pragma pack(1)\n char c; };\n#pragma pack()\nstruct S { char x; struct T t; char y; };",
  "pragma pack set inside a union": "union S { int b;\n#pragma pack(1)\n char a[5]; };\n#pragma pack()",
  "pragma pack set after a bit-field": "struct S { char a; long b:30;\n#pragma pack(1)\n char c; };\n#pragma pack()",
  // MSVC takes 16 levels of nested definitions (fatal error C1046 past them); GCC and SDCC more.
  "structs nested 16 deep": "struct S { char a; " + "struct { char b; ".repeat(15) + "short x; " + "} m; ".repeat(15) + "};",
  // A carriage return on its own: a line end to GCC and SDCC, a space to MSVC; the same layout here.
  "carriage returns between members": "struct S { char a;\rint b;\r\nshort c;\r};",
  // Every C example: nested structs, unions, arrays, pointers and enums on every target.
  ...Object.fromEntries(examples.filter((e) => e.language === "c").map((e) => [`example: ${e.name}`, e.code])),
};

/**
 * Cases that some or all of the compilers reject: on every target the engine must reject one
 * exactly where the compiler does, and lay it out as the compiler does where it accepts it.
 */
const REJECTIONS: Record<string, string> = {
  // A macro is not expanded before its #define.
  "macro used before its definition": "struct S { char a[M]; };\n#define M 4\nstruct T { char b[M]; };",
  // A bit-field no wider than its type: _Bool's 1 bit (8 under MSVC), int's 16 on AVR and the 8051.
  "bit-field wider than int": "struct S { char c; int a:33; };",
  "bit-field wider than char": "struct S { char c; char a:9; };",
  "bit-field wider than _Bool": "struct S { char c; _Bool a:2; };",
  "unnamed bit-field wider than char": "struct S { char a; char :0; char :9; };",
  "31-bit int field": "struct S { char c; int b:31; };",
  "32-bit unsigned field": "struct S { char c; unsigned a:32; };",
  "33-bit long field": "struct S { char c; long a:33; };",
  "enum field of 17 bits": "enum E { E_X = 1 }; struct S { char c; enum E a:17; };",
  // A flexible array member: last, in a struct with another member, never in a union under GCC.
  "flexible array member alone": "struct S { int d[]; };",
  "flexible array member in a union": "union S { char c; int d[]; };",
  "flexible array member not last": "struct S { char a; int d[]; char b; };",
  // GNU zero-length arrays: anywhere under GCC; SDCC takes one for a flexible array member, MSVC
  // accepts one last in a struct, or in a union.
  "zero-length array in the middle": "struct S { char a; int z[0]; char b; };",
  "zero-length array last": "struct S { char a; int z[0]; };",
  "zero-length array alone": "struct S { char c[0]; };",
  "zero-length arrays in a union": "union S { char c[0]; int d[0]; };",
  "zero-length array first in a union": "union S { int d[0]; char c; };",
  "zero-length array from an expression": "struct S { char a; double z[2 - 2]; };",
  "zero-length inner dimension": "struct S { char a; int z[2][0]; };",
  "zero-length array typedef": "typedef int Z[0]; struct S { char a; Z z; };",
  "struct ending in a zero-length array as a member": "struct T { char a; int z[0]; }; struct S { struct T t; char b; };",
  "struct ending in a flexible array member as a member": "struct T { char a; int z[]; }; struct S { struct T t; char b; };",
  // Arrays of an aligned typedef aligned beyond its size (GCC rejects them; MSVC keeps the elements 4 apart).
  "array of an over-aligned typedef": "typedef int I8 __attribute__((aligned(8))); struct S { I8 b[1]; };",
  "array of an over-aligned pointer typedef": "typedef int *IP __attribute__((aligned(32))); struct S { char a; IP b[2]; };",
  "array typedef of an over-aligned typedef": "typedef short S4 __attribute__((aligned(4))); typedef S4 A[2]; struct S { char a; };",
  "array of an over-aligned typedef in sizeof": "typedef int I8 __attribute__((aligned(8))); struct S { char a[sizeof(I8[2])]; };",
  "declspec-aligned typedef array": "typedef __declspec(align(8)) int I8; struct S { char c; I8 b[2]; };",
  // Integer constant expressions with no constant value under GCC: a signed overflow, a shift by
  // the width or more, a negative value shifted left (SDCC and MSVC fold them to the wrapped value).
  "signed overflow in an array size": "struct S { char a[(0x7fffffff + 1) < 0 ? 1 : 2]; char z; };",
  "signed multiplication overflow": "struct S { char a[0x7fffffff * 2 < 0 ? 1 : 2]; char z; };",
  "negative value shifted left": "struct S { char a[(-1 << 1) < 0 ? 1 : 2]; char z; };",
  "floating array size": "struct S { char a[2.0]; };",
  // Old-style definitions, which SDCC rejects.
  "K&R function definition before a struct": "int f(a, b) int a; char b; { return a + b; }\nstruct S { char a; int b; };",
  // _Complex: GCC's alone; and typeof: GCC's typeof, __typeof and __typeof__, MSVC's __typeof__.
  "complex members": "struct S { char a; float _Complex f; char b; double _Complex d; char c; long double _Complex l; char e; };",
  "typeof members": "struct T { int x; }; struct S { char a; __typeof__(int) b; __typeof__(struct T) t; __typeof__(double) d; __typeof__(char *) p; };",
  "typeof of expressions": "struct S { char a; __typeof__(1L) b; __typeof__(sizeof(int)) c; __typeof__('a') d; char e[sizeof(__typeof__(\"abc\"))]; };",
  "gnu typeof": "struct S { char a; typeof(long long) b; __typeof(short) c; };",
  "long double members": "struct S { char a; long double ld[2]; char b[_Alignof(long double)]; };",
  "structs nested 17 deep": "struct S { char a; " + "struct { char b; ".repeat(16) + "short x; " + "} m; ".repeat(16) + "};",
  // A carriage return on its own ends a // comment or a #define under GCC and SDCC; MSVC reads it as
  // a space, so the comment or the macro takes the struct and there is nothing to lay out.
  "carriage return ending a comment": "// note\rstruct S { char a; int b; };",
  "carriage return ending a #define": "#define N 3\rstruct S { char a[N]; int b; };",
  // GCC's __int128: on its 64-bit targets only; the 32-bit and 8-bit ones, MSVC and SDCC reject it.
  "__int128 members": "struct S { char c; __int128 a; char d; unsigned __int128 u; signed __int128 s; __int128 unsigned v; };",
  "__int128 typedef names": "typedef __int128 I128; struct S { char c; __int128_t a; __uint128_t b; char d; I128 e; };",
  "__int128 bit-fields": "struct S { char c; __int128 a : 100; unsigned __int128 b : 28; char d; unsigned __int128 e : 65; };",
  "__int128 in constant expressions":
    "struct S { char a[sizeof(__int128)]; char b[_Alignof(unsigned __int128)]; char c[(__int128)-1 < 0 ? 1 : 2]; char d[(int)(((unsigned __int128)1 << 100) >> 98)]; char e[sizeof(__uint128_t) + (__int128_t)1]; char z; };",
  "__int128 bit-field wider than 128 bits": "struct S { char c; __int128 a : 129; };",
};

/** Named top-level members of the case's last definition: [name, bit-field width or undefined]. */
type Members = { kind: "struct" | "union"; tag: string; members: [string, number | undefined][] };
const memberCache = new Map<string, Members | undefined>();
function membersOf(code: string): Members | undefined {
  if (memberCache.has(code)) return memberCache.get(code);
  // As the first target that lays it out sees it: the cases keep their members on every target.
  let def: ReturnType<typeof analyzeStruct>["definition"] | undefined;
  for (const t of TARGETS) {
    const a = analyzeStruct(code, t.selection);
    if (a.errors.length === 0) {
      def = a.definition;
      break;
    }
  }
  const found: Members | undefined = def
    ? { kind: def.isUnion ? "union" : "struct", tag: def.name, members: def.members.filter((m) => m.name).map((m) => [m.name, m.bitField]) }
    : undefined;
  memberCache.set(code, found);
  return found;
}
const isBitfield = ([, width]: [string, number | undefined]) => width !== undefined;

/**
 * The translation unit for case i. Each case is compiled on its own, since the examples reuse
 * type names; its symbols carry the case's index.
 */
function probeSource(i: number): string {
  const code = source(entries[i]!);
  const found = membersOf(code);
  // The short type names it uses, declared as the Verification Code program declares them.
  const { architecture, dataModel } = resolvePlatform(TARGETS[0]!.selection);
  const declared = CCodeGenerator.shortTypeNameDeclarations(code, { architecture, dataModel, language: "c" });
  // No target lays it out: whether the compiler takes it is all there is to measure.
  if (!found) return `${declared}${code}\nconst unsigned char sv_${i}[] = { 0xA5 };\n`;
  const { kind, tag, members } = found;
  const t = `${kind} ${tag}`;
  const values = [`sizeof(${t})`, `_Alignof(${t})`, ...members.filter((m) => !isBitfield(m)).map(([m]) => `offsetof(${t}, ${m})`)];
  const out = [
    "#include <stddef.h>",
    "#include <stdint.h>",
    "#define LO(v) ((unsigned char)((v) & 0xff))",
    "#define HI(v) ((unsigned char)(((v) >> 8) & 0xff))",
    ...(declared ? [declared] : []),
    code,
    `const unsigned char sv_${i}[] = { 0xA5, ${values.map((v) => `LO(${v}), HI(${v})`).join(", ")} };`,
    ...members.filter(isBitfield).map(([m]) => `const ${t} bi_${i}_${m} = { .${m} = -1 };`),
  ];
  return `${out.join("\n")}\n`;
}

/** Bytes of each data symbol: from objdump -s (one section per symbol), or SDCC's .db lines. */
function readSymbols(text: string, sdcc: boolean): Map<string, number[]> {
  const symbols = new Map<string, number[]>();
  let current: number[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (sdcc) {
      const label = /^_(\w+):/.exec(line);
      const data = /^\s+\.(db|byte|dw|ds)\s+([^;]*)/.exec(line);
      if (label) symbols.set(label[1]!, (current = []));
      else if (current && data) {
        const values = data[2]!.split(",").map((v) => parseInt(v.trim().replace(/^#/, ""), 16));
        if (data[1] === "ds") current.push(...new Array<number>(parseInt(data[2]!, 10)).fill(0));
        else if (data[1] === "dw") for (const v of values) current.push(v & 0xff, (v >> 8) & 0xff);
        else current.push(...values);
      } else if (current && /^\s*\.(area|globl)|^\s*\S+:/.test(line)) current = null;
      continue;
    }
    const section = /^Contents of section (\S+):$/.exec(line);
    if (section) {
      const name = section[1]!.split(/[.$]/).pop()!;
      symbols.set(name, (current = []));
      continue;
    }
    const row = /^ [0-9a-f]+ (.{35})/.exec(line);
    if (current && row) {
      const hex = row[1]!.replace(/[^0-9a-f]/g, "");
      for (let i = 0; i + 1 < hex.length; i += 2) current.push(parseInt(hex.slice(i, i + 2), 16));
    }
  }
  return symbols;
}

/** The object file does not show the layout, e.g. SDCC truncating an initializer after `int :0`. */
class Unmeasurable extends Error {}

interface Measured {
  size: number;
  align: number;
  offsets: Record<string, number>;
  bits: Record<string, [number, number]>;
}

/** Bits come out in memory order: from the least significant bit of each byte, or the most on big-endian targets. */
function measured(symbols: Map<string, number[]>, code: string, i: number, bigEndian: boolean): Measured {
  const { members } = membersOf(code)!;
  const sv = symbols.get(`sv_${i}`);
  if (!sv || sv[0] !== 0xa5) throw new Error(`sv_${i} not found in the object file`);
  const word = (k: number) => sv[1 + 2 * k]! | (sv[2 + 2 * k]! << 8);
  const plain = members.filter((m) => !isBitfield(m)).map(([m]) => m);
  const bits: Measured["bits"] = {};
  for (const [m, declared] of members) {
    if (declared === undefined) continue;
    const section = symbols.get(`bi_${i}_${m}`);
    if (!section) throw new Error(`bi_${i}_${m} not found in the object file`);
    // A section may be padded out to its alignment; one shorter than the type was truncated.
    if (section.length < word(0)) {
      throw new Unmeasurable(`the compiler emitted ${section.length} bytes for '${m}'s ${word(0)}-byte initializer`);
    }
    const image = section.slice(0, word(0));
    const set: number[] = [];
    image.forEach((byte, b) => {
      for (let k = 0; k < 8; k += 1) if ((byte >> (bigEndian ? 7 - k : k)) & 1) set.push(b * 8 + k);
    });
    // The field's bits are the run from the first set bit. A store of fewer than all of them
    // (MSVC's C compiler converts the value to _Bool when the field shares a _Bool's unit) still
    // starts the run where the field starts; anything else means the probe misread the object.
    const first = set[0] ?? -1;
    if (set.length === 0 || set.length > declared || set.some((bit, k) => bit !== first + k)) {
      throw new Error(`bi_${i}_${m}: bits ${JSON.stringify(set)} are not a run of at most ${declared} bits`);
    }
    bits[m] = [first, declared];
  }
  return {
    size: word(0),
    align: word(1),
    offsets: Object.fromEntries(plain.map((m, k) => [m, word(2 + k)])),
    bits,
  };
}

/**
 * The engine's layout: the natural one, or for a packed case the packed layout analyzeStruct
 * works out in that syntax, exactly as the Struct Layout tool asks for it.
 */
function modelled(entry: Entry, selection: PlatformSelection): Measured {
  const analysis = analyzeStruct(entry.code, selection, { packing: entry.packing });
  expect(analysis.errors.map((e) => e.message)).toEqual([]);
  if (entry.packing) expect(analysis.packing).toBe(entry.packing);
  const result = (entry.packing ? analysis.packed : analysis.result)!;
  const offsets: Measured["offsets"] = {};
  const bits: Measured["bits"] = {};
  for (const m of result.members) {
    if (!m.member.name) continue;
    if (m.member.bitField === undefined) offsets[m.member.name] = m.offset;
    else bits[m.member.name] = [m.bitOffset ?? -1, m.member.bitField];
  }
  return { size: result.totalSize, align: result.struct.alignment ?? 0, offsets, bits };
}

/**
 * A case as written, or packed in one syntax. A packed case is compiled from applyPacking's
 * output, the source the Verification Code tool prints for Packed mode. `__packed` has no case:
 * only Keil and IAR accept it, and neither can be run here.
 */
interface Entry {
  label: string;
  code: string;
  packing?: PackingSyntax;
  /** One of REJECTIONS: the engine must reject it wherever the compiler does. */
  rejection?: boolean;
}
const source = (entry: Entry) => (entry.packing ? applyPacking(entry.code, entry.packing) : entry.code);

const PACKED_VARIANTS: { syntax: PackingSyntax; label: string }[] = [
  { syntax: "pragma", label: "#pragma pack(1)" },
  { syntax: "attribute", label: "__attribute__((packed))" },
];
const entries: Entry[] = [
  ...Object.entries(CASES).flatMap(([label, code]) => [
    { label, code },
    ...PACKED_VARIANTS.map((v) => ({ label: `${label} [${v.label}]`, code, packing: v.syntax })),
  ]),
  ...Object.entries(REJECTIONS).map(([label, code]) => ({ label, code, rejection: true })),
];
/** Whether the platform's compiler takes this case's packing syntax, as the app offers it. */
const appliesTo = (entry: Entry, target: Target) =>
  entry.packing === undefined ||
  packingSyntaxesFor(target.selection.os, target.selection.dataModel).includes(entry.packing);

const refs = new References<Measured>("c");
afterAll(() => refs.save());

for (const target of TARGETS) {
  const installed = target.msvc ? vcvarsall !== null : hasTool(target.cc);
  if (!installed && (target.msvc ? requireMsvc : requireCompilers)) {
    it(`${target.cc} is installed for ${target.name}`, () => {
      throw new Error(target.msvc ? `${MSVC_MISSING}, and SP_REQUIRE_MSVC is set` : `${target.cc} not found, and SP_REQUIRE_COMPILERS is set`);
    });
    continue;
  }
  // Without the compiler, the layouts are checked against its recorded answers.
  const compile = installed && !useReferences;
  describe(`layouts match ${target.name}${compile ? "" : " (recorded answers)"}`, () => {
    const sdcc = target.cc === "sdcc";
    /** Symbols per case index, or the compiler's error for a case it rejects. */
    const results = new Map<number, Map<string, number[]> | string>();

    beforeAll(async () => {
      if (!compile) return;
      const dir = mkdtempSync(join(tmpdir(), "sp-cc-"));
      const cases = entries.flatMap((entry, i) => (appliesTo(entry, target) ? [i] : []));
      for (const i of cases) writeFileSync(join(dir, `case_${i}.c`), probeSource(i));
      if (target.msvc) {
        // One cl run compiles every case; a case it rejects leaves no .obj and its errors in the output.
        writeFileSync(join(dir, "cases.rsp"), cases.map((i) => `case_${i}.c`).join("\n"));
        const { output } = await msvc(target.msvc, ["/c", "/w", "/TC", ...target.flags, "@cases.rsp"], dir);
        for (const i of cases) {
          const obj = join(dir, `case_${i}.obj`);
          const errors = output.split(/\r?\n/).filter((l) => l.startsWith(`case_${i}.c(`) && /error/.test(l));
          results.set(i, existsSync(obj) && errors.length === 0 ? readCoffSymbols(readFileSync(obj)) : errors.join("\n") || output.trim());
        }
        return;
      }
      const quote = (args: string[]) => args.map((a) => `'${a}'`).join(" ");
      // Freestanding: GCC's own <stddef.h> and <stdint.h>, so no target C library is needed.
      const common = ["-std=gnu11", "-ffreestanding", "-w", "-O0", "-c", "-fdata-sections", "-fno-common"];
      const objdump = target.cc.replace(/gcc$/, "objdump");
      const each = sdcc
        ? `if sdcc ${quote(target.flags)} -c "$f" -o "$b.rel" > "$b.err" 2>&1; then :; else rm -f "$b.asm"; fi`
        : `if ${target.cc} ${quote([...target.flags, ...common])} -o "$b.o" "$f" 2> "$b.err"; then ${objdump} -s "$b.o" > "$b.dump"; fi`;
      await tool("sh", ["-c", `for f in case_*.c; do b="\${f%.c}"; ${each}; done`], dir);

      for (const i of cases) {
        const output = join(dir, `case_${i}.${sdcc ? "asm" : "dump"}`);
        results.set(
          i,
          existsSync(output)
            ? readSymbols(readFileSync(output, "utf8"), sdcc)
            : readFileSync(join(dir, `case_${i}.err`), "utf8").trim(),
        );
      }
    }, 600_000);

    entries.forEach((entry, i) => {
      if (!appliesTo(entry, target)) return;
      const { label } = entry;
      const code = source(entry);
      const key = `${target.name} | ${label}`;
      refs.declare(key);
      it(label, (ctx) => {
        // What the engine says on this target, as the Struct Layout tool asks for it.
        const rejects = analyzeStruct(entry.code, target.selection, { packing: entry.packing }).errors.map((e) => e.message);
        let now: Answer<Measured> | undefined;
        if (compile) {
          const symbols = results.get(i)!;
          if (typeof symbols === "string") {
            now = { rejected: symbols.split("\n").find((l) => /error/i.test(l)) ?? symbols };
          } else if (!membersOf(code)) {
            // The compiler takes what the engine lays out on no target.
            expect(rejects, `${target.cc} accepts it`).toEqual([]);
          } else {
            try {
              now = { layout: measured(symbols, code, i, resolvePlatform(target.selection).architecture.endianness === "big") };
            } catch (err) {
              if (!(err instanceof Unmeasurable)) throw err;
              now = { unmeasurable: err.message };
            }
          }
        }
        const truth = refs.answer(key, now);
        if ("rejected" in truth) {
          // Both reject it. Otherwise the compiler has no layout to compare, and one of REJECTIONS
          // must be rejected by the engine too.
          if (rejects.length > 0) return;
          if (entry.rejection) expect.fail(`${target.cc} rejects it (${truth.rejected}), and the engine lays it out`);
          if (process.env.SP_CROSS_VERBOSE) console.log(`[skip] ${target.name} | ${label} | ${truth.rejected}`);
          ctx.skip(`${target.cc} rejects it: ${truth.rejected}`);
          return;
        }
        // The compiler takes it: so must the engine.
        expect(rejects, `${target.cc} accepts it`).toEqual([]);
        if ("unmeasurable" in truth) {
          if (process.env.SP_CROSS_VERBOSE) console.log(`[skip] ${target.name} | ${label} | ${truth.unmeasurable}`);
          ctx.skip(truth.unmeasurable);
          return;
        }
        const actual = modelled(entry, target.selection);
        if (process.env.SP_CROSS_VERBOSE && JSON.stringify(actual) !== JSON.stringify(truth.layout)) {
          console.log(`[diff] ${target.name} | ${label}\n  engine:   ${JSON.stringify(actual)}\n  compiler: ${JSON.stringify(truth.layout)}`);
        }
        expect(actual).toEqual(truth.layout);
      });
    });
  });
}
