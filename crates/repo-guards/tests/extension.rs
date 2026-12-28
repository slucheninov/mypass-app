//! Guards for the vendored Chromium extension under `extension/`: its suites are discovered, the
//! manifest key pins the extension id, the host name is the one the registrar writes, and the copied
//! tests do not depend on the old repository layout.
//!
//! test-only support code: helpers here unwrap and index freely, a guard must fail loudly.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use base64::Engine as _;
use repo_guards::{bash_command, read, repo_root};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

const EXTENSION_ID: &str = "hjijbabodfldconmhdcdphlbgaajkejn";

fn suites() -> Vec<String> {
    let mut found: Vec<String> = std::fs::read_dir(repo_root().join("extension/tests"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".test.js"))
        .map(|n| format!("extension/tests/{n}"))
        .collect();
    found.sort();
    found
}

#[test]
fn extension_suites_are_discovered_and_manifest_pins_the_extension_id() {
    // 41 is the pin of the import from the old repository; a suite added later raises it here
    // (42: `locales.test.js`, 43: `actionIcon.test.js`, 44: `popupUnlock.test.js`, 45: `popupPairing.test.js`,
    // 46: `popupMenus.test.js`, 47: `registrationForm.test.js`, 48: `registrationRelay.test.js`,
    // 49: `personFill.test.js`, 50: `personRelay.test.js`, 51: `socialSignIn.test.js`,
    // 52: `socialSignInBackground.test.js`, 53: `socialSignInPopup.test.js`,
    // 54: `socialSignInPage.test.js`, 55: `contactForm.test.js`, 56: `totpContext.test.js`,
    // 57: `confirmPassword.test.js`, 58: `saveAfterSubmit.test.js`,
    // 59: `popupTouchIdFirst.test.js`, 60: `passkeySheet.test.js`, 61: `socialSignInStore.test.js`,
    // 62: `autofillOfferSheet.test.js`, 63: `autofillOfferPage.test.js`,
    // 64: `socialSaveSheet.test.js`, 65: `paymentCard.test.js`, 66: `cardForm.test.js`,
    // 67: `cardFill.test.js`, 68: `cardCapture.test.js`, 69: `cardSaveSheet.test.js`,
    // 70: `otpBoxes.test.js`, 71: `formSections.test.js`, 72: `automaticCode.test.js`,
    // 73: `loginSaveSheet.test.js`, 74: `hostedCard.test.js`,
    // 75: `extensionDesign.test.js`).
    let found = suites();
    assert_eq!(found.len(), 75);
    for pinned in [
        "passkeySheet",
        "socialSignInStore",
        "autofillOfferSheet",
        "autofillOfferPage",
        "socialSaveSheet",
        "paymentCard",
        "cardForm",
        "cardFill",
        "hostedCard",
        "extensionDesign",
        "cardCapture",
        "cardSaveSheet",
        "loginSaveSheet",
    ] {
        assert!(found.contains(&format!("extension/tests/{pinned}.test.js")));
    }
    let manifest: serde_json::Value =
        serde_json::from_str(&read("extension/manifest.json")).unwrap();
    let key = manifest["key"].as_str().expect("manifest.json needs a key");
    let der = base64::engine::general_purpose::STANDARD
        .decode(key)
        .unwrap();
    let digest = Sha256::digest(&der);
    let id: String = digest[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 0x0f])
        .map(|n| char::from(b'a' + n))
        .collect();
    assert_eq!(id, EXTENSION_ID);
}

#[test]
fn background_names_the_native_host() {
    assert!(read("extension/background.js").contains("com.mypass.chromehost"));
}

#[test]
fn copied_suites_reference_no_old_repo_paths() {
    // `MyPass/` alone would hit prose such as `/Unlock MyPass/` regexes, so only path shapes count.
    const FORBIDDEN: [&str; 6] = [
        "ChromeExtension/",
        "../../../",
        "Packages/",
        "MyPass/UI/",
        ".swift",
        "/Users/",
    ];
    let mut files: Vec<PathBuf> = Vec::new();
    let mut dirs = vec![repo_root().join("extension/tests")];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
    }
    assert!(!files.is_empty());
    for file in files {
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        for needle in FORBIDDEN {
            assert!(
                !text.contains(needle),
                "{} contains the old-repo path `{needle}`",
                file.display()
            );
        }
    }
}

#[test]
fn extension_list_count_matches_glob() {
    // `--list` runs before the script's node preflight and needs no node.
    let out = match bash_command()
        .args(["scripts/test-extension.sh", "--list"])
        .current_dir(repo_root())
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            println!("skipped: cannot run bash: {e}");
            return;
        }
    };
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let listed: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim_end_matches('\r').to_owned())
        .collect();
    assert_eq!(listed, suites());
}

#[test]
fn test_sh_js_part_invokes_test_extension_sh() {
    let script = read("scripts/test.sh");
    assert!(script.contains("scripts/test-extension.sh"));
    assert!(script.contains("--no-js"));
}
