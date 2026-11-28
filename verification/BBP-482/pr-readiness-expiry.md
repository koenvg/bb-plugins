# Tasks Plus PR readiness at expiry

BBP-482 found that a BBP-456 candidate could show “Ready to merge” in both the PR chip and its accessible name in the first commit after expiry. A parent layout effect captured that commit. The settled chip showed “Open”. The probe measured committed DOM and did not establish a painted flash.

The merged [BBP-456 fix](https://github.com/koenvg/bb-plugins/pull/449) reads the current freshness snapshot during render, so a rerender does not have to wait for the expiry timer. On main at `cdc80e4b`, the same owned Chromium probe confirmed that the first commit after expiry showed “Open” and omitted readiness from the accessible name. Exactly one hour old still qualified as fresh. Expired and future-dated evidence showed no readiness on first mount.

The [first-commit regression test](../../bb-plugin-tasks-plus/views/list/work-status-rich-refresh.test.tsx) advances the clock past expiry without running the timer, forces a rerender, and checks the accessible name during that commit. No additional product code or test change was needed for BBP-482. Installed BB acceptance was not run.
