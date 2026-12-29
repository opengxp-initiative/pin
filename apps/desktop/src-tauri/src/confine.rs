//! Windows path rules that need no Windows to test. The Windows file layer opens each path without following
//! links, then asks the system where the opened handle really is (`GetFinalPathNameByHandle`, which resolves
//! symlinks, junctions and mount points at every level) and passes both strings here. A junction anywhere in
//! the chain makes the real location differ from the requested one, so it is denied like a symlink on the Mac.
//! Compiled on every platform so the logic is tested by the Mac `cargo test`.
#![cfg_attr(not(windows), allow(dead_code))]

const RESERVED: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];

/// A single path component Windows would not treat literally: a stream (`name:stream`), a device name, a
/// trailing dot or space (stripped by Win32, so `a.md.` would open `a.md`), or a wildcard or control character.
pub fn name_ok(name: &str) -> bool {
    if name.is_empty() || name.ends_with('.') || name.ends_with(' ') {
        return false;
    }
    if name
        .chars()
        .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    !device(name.split('.').next().unwrap_or(name))
}

fn device(stem: &str) -> bool {
    let stem = stem.trim_end().to_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        })
    };
    RESERVED.contains(&stem.as_str()) || numbered("COM") || numbered("LPT")
}

/// Splits a Windows path into comparable parts: no `\\?\` prefix, either separator, case folded
/// (NTFS compares names case-insensitively).
fn parts(path: &str) -> Vec<String> {
    let path = path
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| path.strip_prefix(r"\\?\").unwrap_or(path).to_string());
    path.split(['\\', '/'])
        .filter(|part| !part.is_empty())
        .map(str::to_lowercase)
        .collect()
}

/// True when the handle that was opened for `root`\\`relative` really lives at that location.
/// Anything else (a link, a junction, a renamed parent) is a different location and is denied.
pub fn confined(root_final: &str, opened_final: &str, relative: &str) -> bool {
    let mut expected = parts(root_final);
    expected.extend(parts(relative));
    parts(opened_final) == expected
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = r"\\?\C:\Users\ann\Docs";

    #[test]
    fn a_file_opened_where_it_was_asked_for_is_confined() {
        assert!(confined(
            ROOT,
            r"\\?\C:\Users\ann\Docs\sub\a.md",
            "sub/a.md"
        ));
        assert!(confined(
            ROOT,
            r"\\?\c:\users\ann\docs\SUB\A.MD",
            r"sub\a.md"
        ));
    }
    #[test]
    fn a_junction_or_symlink_in_the_chain_moves_the_real_location() {
        // docs\linked is a junction to D:\secrets: the handle for docs\linked\a.md reports its real place.
        assert!(!confined(ROOT, r"\\?\D:\secrets\a.md", "linked/a.md"));
        // A junction to a sibling inside the root is still a different path than asked for.
        assert!(!confined(
            ROOT,
            r"\\?\C:\Users\ann\Docs\real\a.md",
            "linked/a.md"
        ));
        assert!(!confined(ROOT, r"\\?\C:\Users\ann\Docs2\a.md", "a.md"));
        assert!(!confined(ROOT, r"\\?\C:\Users\ann\Docs\a.md\extra", "a.md"));
    }
    #[test]
    fn a_renamed_root_is_not_the_granted_folder() {
        assert!(!confined(ROOT, r"\\?\C:\Users\ann\Moved\a.md", "a.md"));
    }
    #[test]
    fn network_paths_compare_without_the_verbatim_prefix() {
        assert!(confined(
            r"\\?\UNC\srv\share\docs",
            r"\\srv\share\docs\a.md",
            "a.md"
        ));
        assert!(!confined(
            r"\\?\UNC\srv\share\docs",
            r"\\srv\other\docs\a.md",
            "a.md"
        ));
    }
    #[test]
    fn names_windows_would_reinterpret_are_refused() {
        for bad in [
            "a.md:hidden",
            "a.md.",
            "a.md ",
            "CON",
            "nul.txt",
            "Com1.md",
            "LPT9",
            "a|b.md",
            "a?.md",
            "",
            "tab\t.md",
            "aux .md",
        ] {
            assert!(!name_ok(bad), "{bad:?}");
        }
        for good in [
            "a.md",
            "Quarterly report (final).docx",
            "console.md",
            "com10.md",
            "ü.txt",
        ] {
            assert!(name_ok(good), "{good:?}");
        }
    }
}
