## A: 600 monitors every 10 s (demand 60 checks/s), 60 s window
checks persisted: 3646 (60.8/s), successful 3646; duplicate execution ids: 0
interval drift (actual gap - 10 s) seconds: median 0.127, p95 0.176, p99 0.205, max 0.222

## B: 200 monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy
all 200 incidents open after 3.6 s; all 200 INCIDENT_OPENED alerts SENT after 16.7 s; all 200 recovery executions finished after 100.3 s (last poll: 200 / 200 / 200 / 100.253373)
alert queue delay (created -> sent) s: median 1.884, p95 13.168, max 13.396; webhook sink received 596 POSTs (alerts + recovery actions)
recovery outcomes: ESCALATED=200; max incidents per monitor: 1; monitors with >1 active incident: 0; incidents with >1 recovery execution: 0
