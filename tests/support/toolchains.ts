import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Toolchains the recorded answers (tests/references) come from, where a test picks the toolchain
 * itself. Each version is in a file of its own next to this one, which CI installs from too.
 */

/** The nightly that builds core for the tier-3 Rust targets (-Zbuild-std). */
export const RUST_NIGHTLY = readFileSync(join(__dirname, "rust-nightly"), "utf8").trim();

/**
 * The MSVC toolset (Visual Studio 2022 17.14's), set up with vcvarsall -vcvars_ver from whichever
 * Visual Studio has it, its own or installed alongside a newer one. A newer MSVC answers some cases
 * differently: Visual Studio 2026's, on CI's windows-latest, took structs nested 17 deep and made a
 * lone zero-length array 1 byte.
 */
export const MSVC_TOOLSET = readFileSync(join(__dirname, "msvc-toolset"), "utf8").trim();
