## B: 200 monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy
all 200 incidents open after 4.3 s; all 200 INCIDENT_OPENED alerts SENT after 6.3 s; all 200 recovery executions finished after 6.9 s (last poll: 200 / 200 / 200 / 6.902592)
alert queue delay (created -> sent) s: median 0.688, p95 1.868, max 2.235; webhook sink received 543 POSTs (alerts + recovery actions)
recovery outcomes: ESCALATED=200; max incidents per monitor: 1; monitors with >1 active incident: 0; incidents with >1 recovery execution: 0
## B (RECOVERY_MAX_CONCURRENT=16): 200 monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy
all 200 incidents open after 4.2 s; all 200 INCIDENT_OPENED alerts SENT after 4.8 s; all 200 recovery executions finished after 6.6 s (last poll: 200 / 200 / 200 / 6.602759)
alert queue delay (created -> sent) s: median 1.388, p95 2.107, max 2.250; webhook sink received 418 POSTs (alerts + recovery actions)
recovery outcomes: ESCALATED=200; max incidents per monitor: 1; monitors with >1 active incident: 0; incidents with >1 recovery execution: 0
