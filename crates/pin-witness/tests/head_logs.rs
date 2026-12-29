//! The shared head-log corpus (fixtures/make-head-logs.ts): the witness replay judges each log exactly as the offline
//! TypeScript check (scripts/witness-log.ts, tests/chain-conformance.test.ts) does.
use pin_chain::public_key_from_pem;
use pin_witness::log::replay;

/// @req FR-36 INV-07
#[test]
fn the_replay_judges_every_shared_head_log_as_the_offline_check_does() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!("fixtures/head-logs.json")).unwrap();
    let key = public_key_from_pem(fixture["publicKeyPem"].as_str().unwrap()).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let replayed = replay(case["text"].as_str().unwrap(), &key);
        assert_eq!(replayed.is_ok(), case["valid"].as_bool().unwrap(), "{name}: {replayed:?}");
        if let Ok(state) = replayed {
            assert_eq!(state.entries, case["entries"].as_u64().unwrap(), "{name}");
        }
    }
}
