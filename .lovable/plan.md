# P2a — finish and deploy (resume after the secrets question)

Status: the backend part of P2a is written but **not deployed**.
- New shared reconcile helper, new `vm-reconcile` function, `check-vm-status` rewritten (early-return removed).
- labs-watchdog: section 0b now uses reconcileVms, one shared stop budget per run, pending audits, dead `sessions.expires_at` loop removed (H6: expiry actually lives in `virtual_machines.expires_at`, which section 1 already sweeps), scoped runs skip access_sessions expiry, stuck dry-run Describes first.
- cleanup-idle-labs: shared budget, pending audits plus stop_pending marker, ghost writes routed through markVmGone, scoped runs skip sections 5–7, Guac orphan cleanup keeps protected and active VMs, stuck dry-run Describes first.
- vm-stop.ts: markStopPending, stopAuditResult; a successful stop clears stop_pending.

## Remaining steps
1. Fix the labs-watchdog type-check crash (the Deno tool itself panicked; re-run the check, then fix any real errors).
2. SPA E1: /vms calls vm-reconcile for visible rows when the page loads and when Refresh is clicked (limited to once every 30s), then reloads. Replace the 15s provisioning-only poll. Rows the sync changed show "Synced from AWS · HH:MM IST". Rows in protected_drift show an amber "Drift (protected)" chip.
3. SPA E2: in guac-connect's ready-gate, if the saved status (not drift) is stopped or deallocated, return REMINT_REQUIRED and let callers run the existing remint path. failed and terminated still throw.
4. E3: confirm stopped is treated the same as deallocated in the learner card, Admin Start, RESUMABLE_STATUSES and RESUMABLE_VM_STATUSES (both already list it).
5. Deploy only: vm-reconcile, check-vm-status, labs-watchdog, cleanup-idle-labs. No migration, no publish. Do not touch types.ts or guacamole-proxy.
6. Later task, not in this plan: set CLEANUP_HELD_VM_IDS and SOFT_EXPIRY_MODE=dry-run. The user adds these in Project Settings → Secrets.
