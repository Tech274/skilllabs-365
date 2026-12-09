# Connect / Session Lifecycle

| Event | Session | Minutes | VM | Notes |
| --- | --- | --- | --- | --- |
| Connect | session opened (active) | clock starts | VM running | tokenized desktop only, fail-closed |
| Learner Leave | session ended (minutes deducted) | billable minutes session open → leave are deducted from the lab wallet | VM deallocated (soft-stop) — SAME VM resumed on Start | never deleted |
| Start after Leave | new session | wallet must have remaining minutes and an open window | same allocation powered back on (remint) | blocked with a clear message when exhausted / window ended — VM still held |
| Soft-expiry (end_date EOD IST or minutes exhausted) | active session ended | remaining minutes hit 0 | VM deallocated + learner/admin notified | never a silent terminate |
| Admin Delete | sessions ended | — | VM terminated | requires typing DELETE |
