use rustc_hash::FxHashSet;

pub const DEFAULT_GOOS: &str = "linux";
pub const DEFAULT_GOARCH: &str = "amd64";
/// Latest Go minor release tag enabled in the built-in release tag table (`go1.1`..=`go1.27`).
const MAX_GO_MINOR_RELEASE: u32 = 27;

/// Official Go `KnownOS` table from `src/internal/syslist/syslist.go` (Go 1.27).
/// `unix` is deliberately absent: it is a build tag, never a GOOS filename suffix.
pub const KNOWN_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "wasip1",
    "windows",
    "zos",
];

/// Official Go `UnixOS` table from `src/internal/syslist/syslist.go` (Go 1.27).
/// Used exclusively for the `unix` build tag, never for filename suffix matching.
pub const UNIX_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "linux",
    "netbsd",
    "openbsd",
    "solaris",
];

/// Official Go `KnownArch` table from `src/internal/syslist/syslist.go` (Go 1.27).
pub const KNOWN_ARCH: &[&str] = &[
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "ppc64",
    "ppc64le",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc",
    "sparc64",
    "wasm",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoTarget {
    pub goos: String,
    pub goarch: String,
    pub cgo: bool,
    pub extra_tags: FxHashSet<String>,
}

impl Default for GoTarget {
    fn default() -> Self {
        Self {
            goos: DEFAULT_GOOS.to_string(),
            goarch: DEFAULT_GOARCH.to_string(),
            cgo: true,
            extra_tags: FxHashSet::default(),
        }
    }
}

impl GoTarget {
    pub fn from_config(target_spec: Option<&str>, extra_tags: &[String]) -> Result<Self, String> {
        let mut target = Self::default();
        if let Some(spec) = target_spec {
            let (goos, goarch) = parse_go_target(spec)?;
            target.goos = goos;
            target.goarch = goarch;
        }
        for raw in extra_tags {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("go_build_tags entries must not be empty".to_string());
            }
            target.extra_tags.insert(trimmed.to_string());
        }
        Ok(target)
    }

    pub fn match_tag(&self, tag: &str) -> bool {
        if tag == self.goos || tag == self.goarch {
            return true;
        }
        if tag == "cgo" {
            return self.cgo;
        }
        if tag == "gc" {
            return true;
        }
        if tag == "unix" {
            return is_unix_os(&self.goos);
        }
        if matches_implied_os(&self.goos, tag) {
            return true;
        }
        if matches_default_arch_tag(&self.goarch, tag) {
            return true;
        }
        if is_supported_release_tag(tag) {
            return true;
        }
        self.extra_tags.contains(tag)
    }
}

pub fn parse_go_target(spec: &str) -> Result<(String, String), String> {
    let trimmed = spec.trim();
    let Some((goos, goarch)) = trimmed.split_once('/') else {
        return Err(format!(
            "invalid Go target \"{spec}\": expected <goos>/<goarch> (e.g. linux/amd64)"
        ));
    };
    if goarch.contains('/') || !is_known_os(goos) || !is_known_arch(goarch) {
        return Err(format!(
            "unsupported Go target \"{spec}\": unknown GOOS \"{goos}\" or GOARCH \"{goarch}\""
        ));
    }
    Ok((goos.to_string(), goarch.to_string()))
}

pub fn is_known_os(name: &str) -> bool {
    KNOWN_OS.contains(&name)
}

pub fn is_unix_os(name: &str) -> bool {
    UNIX_OS.contains(&name)
}

pub fn is_known_arch(name: &str) -> bool {
    KNOWN_ARCH.contains(&name)
}

fn matches_implied_os(goos: &str, tag: &str) -> bool {
    (tag == "linux" && goos == "android")
        || (tag == "solaris" && goos == "illumos")
        || (tag == "darwin" && goos == "ios")
}

/// Default `gogoarchTags()` from Go's `src/internal/buildcfg/cfg.go`.
fn matches_default_arch_tag(goarch: &str, tag: &str) -> bool {
    match goarch {
        "386" => tag == "386.sse2",
        "amd64" => tag == "amd64.v1",
        "arm" => matches!(tag, "arm.5" | "arm.6" | "arm.7"),
        "arm64" => tag == "arm64.v8.0",
        "mips" => tag == "mips.hardfloat",
        "mipsle" => tag == "mipsle.hardfloat",
        "mips64" => tag == "mips64.hardfloat",
        "mips64le" => tag == "mips64le.hardfloat",
        "ppc64" => tag == "ppc64.power8",
        "ppc64le" => tag == "ppc64le.power8",
        "riscv64" => tag == "riscv64.rva20u64",
        "wasm" => matches!(tag, "wasm.satconv" | "wasm.signext"),
        _ => false,
    }
}

fn is_supported_release_tag(tag: &str) -> bool {
    let Some(minor_str) = tag.strip_prefix("go1.") else {
        return false;
    };
    let Ok(minor) = minor_str.parse::<u32>() else {
        return false;
    };
    (1..=MAX_GO_MINOR_RELEASE).contains(&minor)
}

/// Evaluates Go's implicit GOOS/GOARCH filename constraints (`go/build.Context.goodOSArchFile`).
/// Note: `unix` is never in `KNOWN_OS`, so `*_unix.go` always passes this check and relies solely
/// on explicit `//go:build` or `// +build` constraints.
pub fn good_os_arch_file(file_name: &str, target: &GoTarget) -> bool {
    let base = file_name.split('.').next().unwrap_or(file_name);
    let Some((_, after_first)) = base.split_once('_') else {
        return true;
    };
    let mut parts: Vec<&str> = after_first.split('_').collect();
    if parts.last() == Some(&"test") {
        parts.pop();
    }
    let n = parts.len();
    if n >= 2 && is_known_os(parts[n - 2]) && is_known_arch(parts[n - 1]) {
        return target.match_tag(parts[n - 2]) && target.match_tag(parts[n - 1]);
    }
    if n >= 1 && (is_known_os(parts[n - 1]) || is_known_arch(parts[n - 1])) {
        return target.match_tag(parts[n - 1]);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_is_never_a_goos_filename_suffix() {
        let linux = GoTarget::default();
        assert!(!is_known_os("unix"));
        assert!(is_unix_os("linux"));
        assert!(is_unix_os("darwin"));
        assert!(!is_unix_os("windows"));
        assert!(good_os_arch_file("attach_input_unix.go", &linux));
        assert!(good_os_arch_file("discard_unix.go", &linux));
        assert!(good_os_arch_file("upgrade_linux.go", &linux));
        assert!(!good_os_arch_file("upgrade_darwin.go", &linux));
        assert!(!good_os_arch_file("foo_linux_arm64.go", &linux));
        assert!(good_os_arch_file("foo_linux_amd64.go", &linux));
    }

    #[test]
    fn target_tag_matching_handles_implied_and_release_tags() {
        let darwin = GoTarget::from_config(Some("darwin/arm64"), &["custom".into()]).unwrap();
        assert!(darwin.match_tag("darwin"));
        assert!(darwin.match_tag("arm64"));
        assert!(darwin.match_tag("unix"));
        assert!(darwin.match_tag("cgo"));
        assert!(darwin.match_tag("gc"));
        assert!(darwin.match_tag("go1.21"));
        assert!(darwin.match_tag("custom"));
        assert!(!darwin.match_tag("linux"));
        assert!(!darwin.match_tag("mesh_integration"));

        let ios = GoTarget::from_config(Some("ios/arm64"), &[]).unwrap();
        assert!(ios.match_tag("darwin"));
        assert!(ios.match_tag("unix"));

        assert!(GoTarget::from_config(Some("unix/amd64"), &[]).is_err());
        assert!(GoTarget::from_config(Some("linux"), &[]).is_err());
    }
}
