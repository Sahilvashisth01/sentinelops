## api (2 nodes), 100 VUs, 60s
total: 74012 requests, 1215.1 req/s, error rate 0.00%, avg 81 ms, median 74 ms, p95 147 ms, p99 186 ms, max 543 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 6982 | 77 | 74 | 114 | 146 | 350 |
| analytics.incidents | 6982 | 117 | 113 | 171 | 205 | 246 |
| analytics.latency | 6982 | 69 | 65 | 104 | 133 | 172 |
| analytics.overview | 6982 | 119 | 111 | 178 | 375 | 543 |
| analytics.uptime | 6982 | 51 | 49 | 75 | 100 | 203 |
| health | 6982 | 42 | 40 | 64 | 105 | 341 |
| incidents.comment | 1397 | 134 | 132 | 189 | 220 | 258 |
| incidents.get | 6982 | 113 | 109 | 166 | 195 | 247 |
| incidents.list | 6982 | 79 | 75 | 119 | 167 | 208 |
| monitors.create | 1397 | 103 | 100 | 146 | 174 | 201 |
| monitors.delete | 1397 | 102 | 100 | 149 | 179 | 199 |
| monitors.get | 6982 | 61 | 58 | 92 | 117 | 190 |
| monitors.list | 6982 | 69 | 65 | 104 | 145 | 229 |
api: CPU avg 93% max 103% (100% = one core), RSS avg 398 MB max 420 MB
api2: CPU avg 81% max 96% (100% = one core), RSS avg 359 MB max 377 MB
postgres: CPU avg 103% max 142% (100% = one core), RSS avg 2054 MB max 2319 MB
redis: CPU avg 8% max 9% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 33% max 39% (100% = one core), RSS avg 82 MB max 94 MB

## api (2 nodes), 250 VUs, 60s
total: 69083 requests, 1119.7 req/s, error rate 0.00%, avg 220 ms, median 180 ms, p95 464 ms, p99 536 ms, max 1743 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 6517 | 218 | 216 | 295 | 333 | 443 |
| analytics.incidents | 6517 | 393 | 392 | 518 | 589 | 713 |
| analytics.latency | 6517 | 149 | 142 | 236 | 287 | 359 |
| analytics.overview | 6517 | 392 | 388 | 514 | 582 | 775 |
| analytics.uptime | 6517 | 61 | 57 | 92 | 213 | 430 |
| health | 6517 | 125 | 104 | 160 | 959 | 1743 |
| incidents.comment | 1304 | 214 | 214 | 292 | 327 | 400 |
| incidents.get | 6517 | 389 | 386 | 511 | 579 | 706 |
| incidents.list | 6517 | 220 | 219 | 296 | 338 | 449 |
| monitors.create | 1304 | 180 | 178 | 246 | 281 | 333 |
| monitors.delete | 1304 | 178 | 178 | 244 | 289 | 366 |
| monitors.get | 6517 | 132 | 131 | 181 | 207 | 304 |
| monitors.list | 6517 | 141 | 138 | 195 | 230 | 359 |
api: CPU avg 95% max 109% (100% = one core), RSS avg 425 MB max 427 MB
api2: CPU avg 85% max 97% (100% = one core), RSS avg 388 MB max 390 MB
postgres: CPU avg 98% max 136% (100% = one core), RSS avg 2500 MB max 2598 MB
redis: CPU avg 7% max 9% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 32% max 40% (100% = one core), RSS avg 137 MB max 144 MB

