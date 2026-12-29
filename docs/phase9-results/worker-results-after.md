## A: 1200 monitors every 10 s (demand 120 checks/s), 60 s window
checks persisted: 7147 (119.1/s), successful 7147; duplicate execution ids: 0
interval drift (actual gap - 10 s) seconds: median 0.191, p95 0.270, p99 0.296, max 0.601

## B: 200 monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy
all 200 incidents open after 3.3 s; all 200 INCIDENT_OPENED alerts SENT after 5.4 s; all 200 recovery executions finished after 101.4 s (last poll: 200 / 200 / 200 / 101.404629)
alert queue delay (created -> sent) s: median 0.897, p95 2.017, max 2.895; webhook sink received 598 POSTs (alerts + recovery actions)
recovery outcomes: ESCALATED=200; max incidents per monitor: 1; monitors with >1 active incident: 0; incidents with >1 recovery execution: 0
