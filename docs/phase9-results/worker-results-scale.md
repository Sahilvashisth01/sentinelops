## A: 2400 monitors every 10 s (demand 240 checks/s), 60 s window
checks persisted: 11600 (193.3/s), successful 11600; duplicate execution ids: 0
interval drift (actual gap - 10 s) seconds: median 2.410, p95 2.610, p99 2.841, max 3.079

## B (RECOVERY_MAX_CONCURRENT=16): 200 monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy
all 200 incidents open after 4.0 s; all 200 INCIDENT_OPENED alerts SENT after 5.7 s; all 200 recovery executions finished after 102.1 s (last poll: 200 / 200 / 200 / 102.071464)
alert queue delay (created -> sent) s: median 1.094, p95 2.001, max 2.900; webhook sink received 592 POSTs (alerts + recovery actions)
recovery outcomes: ESCALATED=200; max incidents per monitor: 1; monitors with >1 active incident: 0; incidents with >1 recovery execution: 0
