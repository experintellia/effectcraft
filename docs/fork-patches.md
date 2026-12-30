# Fork patches (experintellia/effectcraft)

> **Last updated:** 2026-12-08 · **Change:** first version, written for the merge of upstream `main` 43bdbfdf (3,996 commits after 0.14.0)

Every change this fork (`webxdc` branch) carries on top of `storytold/effectcraft`, with the
automated test that guards it against a merge from upstream. Before merging upstream in, check
that every row still has a passing test; after the merge, run them again
(`packaging/webxdc/fork-tests.txt` lists them in a form CI runs).

Commits are given by their short hash on `webxdc` (the second hash, where there are two, is the
same change from the earlier rebase onto 0.14.0).

| Commit | Fork change | Regression test(s) | Notes |
|---|---|---|---|
| 301f4e03 / acfab565 | AGENTS.md §0: never interact with upstream | none | docs; CLAUDE.md points at it |
| 6bddf274 / 0dcfe494 | File ▸ Export ▸ Telegram Sticker… (`.tgs` / `.webm`), its dialog, render templates | host `telegram_sticker::*` (5); project `render_templates::tests::telegram_sticker_templates_fit_512_and_cap_three_seconds`, `builtins_defaults_and_round_trip`; engine `tests::stubs::templates_save_apply_default_and_persist`; lottie `tgs::tests::crc32_matches_the_check_value`; ui-egui `panels::dialogs::tests::telegram_sticker_dialog_opens_with_the_checks` | the `.tgs` gzip keeps its own CRC-32 since upstream moved the ZIP writer to craft-lottie |
| 10966ed6 / 5fc9c3c1 | Hide what a messenger can't run; Home screen at phone width | ui-egui `menus::tests::hidden_commands_leave_the_menus_and_are_refused`, `ui_phone_width::home_pages_fit_a_phone` | the Home layout was re-applied on upstream's right-to-left rail |
| c3cf4361 / 987be2cb | Package as a webxdc app (`packaging/webxdc/package.sh`, `webxdc.html`, `cargo xtask web --small`) | `node apps/effectcraft-web/tests/loading.mjs` (page structure); packaging check of the built `.xdc` | manifest `source_code_url` names the fork |
| 1aae28b3 / ad15c17c | Fork CI builds the `.xdc` (`webxdc-preview.yml`, `release-webxdc.yml`) | packaging check: the PR's preview build | |
| a4264ef4 / 069a5af3, f1bce592 / 9dab0bf3 | Animated Sticker template | engine `home::templates::tests::animated_sticker_passes_the_telegram_checks` | |
| a1b7ce17 / 95d53b39, 87703a1e / 115614bc | Loading bar with startup stages; timings in Help ▸ About | `node apps/effectcraft-web/tests/loading.mjs`; ui-egui `panels::dialogs::tests::about_shows_the_hosts_note` | the wasm side (`load_stage` calls) is manual only: needs a browser |
| 9acec689 / 4450cfec | Start error reports on the loading page | `node apps/effectcraft-web/tests/loading.mjs` | |
| c01b9768 / d7f6238c | One tap on a text field opens the on-screen keyboard (iOS) | `node apps/effectcraft-web/tests/touch.mjs`; ui-egui `ui_touch_typing::*` (7) | |
| f657537b / 5aa83fd1 | Touch taps land where the finger came down; a right click isn't a tap | `node apps/effectcraft-web/tests/touch.mjs` | |
| d7fcb78b | Drop upstream's Dependabot, Nix and SonarCloud CI | none | the merge of 43bdbfdf also drops upstream's new CI, nightly, signing, failure-issue and notify workflows: they target upstream's infrastructure |
| this merge | Upstream's `ci.yml` kept but manual-only (`workflow_dispatch`): xtask's `ci_full_gate_paths_match_full_ci_paths` reads it; its GPU-sharded gate doesn't run on fork runners | xtask `affected::tests::ci_full_gate_paths_match_full_ci_paths` | |
| this merge | Effect ▸ Install Effect Plug-in… hidden in webxdc (`effect.plugins.install`, new upstream) | ui-egui `menus::tests::hidden_commands_leave_the_menus_and_are_refused` (every hidden id is a command) | |
| c4ff02d2 | Exports are sent to the chat (`webxdc.sendToChat`) | manual only | `files::download` is wasm-only and needs a messenger |
| 19724d6e | Footage survives reopening (wasm paths); reveal commands hidden | engine `footage::doc_path::tests::rooted_paths_count_as_absolute_on_wasm`; ui-egui `menus::tests::hidden_commands_leave_the_menus_and_are_refused` | upstream's new `craft_docpath::resolve_absolute` had the same wasm bug: the fix is re-applied in `footage::doc_path::resolve`. Native tests reach the rule, not the `cfg(wasm32)` wiring: check in the `.xdc` |
| this change | ArtCraft branding removed, as upstream's brand terms ask of modified versions: `docs/brand/` deleted; the app icon in place of the mark (Tools bar, About); no Discord or getartcraft.com links in the header, Help, About, Home (all languages) and README; About and the README say "Unofficial webxdc port, based on EffectCraft by the ArtCraft team"; GitHub and feedback links go to the fork | `packaging/webxdc/check-branding.sh` (run by `package.sh`); ui-egui `panels::dialogs::tests::about_says_this_is_an_unofficial_port`, `i18n::tests::menu_catalogs_have_no_stale_or_duplicate_rows`, `i18n::ui::tests::every_row_is_used_by_a_converted_panel`; engine `tests::session::help_docs_pages_exist_in_the_repository` | in a merge, keep `docs/brand/` deleted and drop new catalog rows for the removed links (the two i18n tests name them). `help.discord`, `help.website`, `help.appPage`, `help.onlineTutorials` and `help.sibling` are gone |
| 292b1c33, 09ac656a, 3187c03c | Release v0.1.0: changelog, licences in the `.xdc`, pinned preview actions | packaging check of the built `.xdc` | |

## Revision history

| Date | Change | Summary |
|---|---|---|
| 2026-12-08 | major | First version, for the merge of upstream `main` 43bdbfdf |
| 2026-12-23 | minor | Merged upstream `main` cdb77433: `files::download` still sends to the chat under upstream's bounded render downloads; the worker error handler keeps `preventDefault`; no test names changed |
| 2026-12-24 | minor | Browser test of the .xdc found that taps never reached the touch input (upstream's egui fork makes it `pointer-events: none`); `touchCover` now turns them on over the fields, checked in `touch.mjs` |
| 2026-12-30 | minor | ArtCraft branding removed; `check-branding.sh` guards the built `.xdc` |
