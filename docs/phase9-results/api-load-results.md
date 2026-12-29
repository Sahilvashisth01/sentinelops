## api, 10 VUs, 60s
total: 23533 requests, 389.3 req/s, error rate 0.00%, avg 25 ms, median 21 ms, p95 58 ms, p99 75 ms, max 264 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 2220 | 18 | 17 | 31 | 39 | 94 |
| analytics.incidents | 2220 | 24 | 23 | 38 | 47 | 61 |
| analytics.latency | 2220 | 19 | 18 | 32 | 41 | 61 |
| analytics.overview | 2220 | 57 | 56 | 79 | 93 | 163 |
| analytics.uptime | 2220 | 34 | 30 | 62 | 76 | 94 |
| health | 2220 | 11 | 9.51 | 21 | 28 | 36 |
| incidents.comment | 444 | 35 | 34 | 55 | 65 | 84 |
| incidents.get | 2220 | 22 | 21 | 37 | 45 | 80 |
| incidents.list | 2220 | 19 | 18 | 32 | 41 | 74 |
| monitors.create | 444 | 29 | 27 | 47 | 56 | 61 |
| monitors.delete | 444 | 28 | 26 | 45 | 54 | 62 |
| monitors.get | 2220 | 14 | 13 | 25 | 32 | 42 |
| monitors.list | 2220 | 33 | 32 | 49 | 59 | 77 |
api: CPU avg 69% max 79% (100% = one core), RSS avg 403 MB max 405 MB
postgres: CPU avg 248% max 267% (100% = one core), RSS avg 1122 MB max 1166 MB
redis: CPU avg 3% max 5% (100% = one core), RSS avg 8 MB max 9 MB
k6: CPU avg 13% max 16% (100% = one core), RSS avg 45 MB max 48 MB

## api, 50 VUs, 60s
total: 25464 requests, 418.1 req/s, error rate 0.00%, avg 118 ms, median 111 ms, p95 205 ms, p99 250 ms, max 587 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 2402 | 106 | 106 | 145 | 164 | 222 |
| analytics.incidents | 2402 | 161 | 163 | 213 | 239 | 276 |
| analytics.latency | 2402 | 95 | 91 | 139 | 159 | 183 |
| analytics.overview | 2402 | 207 | 195 | 294 | 533 | 587 |
| analytics.uptime | 2402 | 125 | 124 | 172 | 211 | 355 |
| health | 2402 | 54 | 51 | 91 | 109 | 125 |
| incidents.comment | 481 | 134 | 136 | 171 | 197 | 218 |
| incidents.get | 2402 | 158 | 160 | 208 | 231 | 320 |
| incidents.list | 2402 | 95 | 90 | 142 | 172 | 290 |
| monitors.create | 481 | 113 | 113 | 152 | 161 | 173 |
| monitors.delete | 481 | 109 | 110 | 143 | 155 | 167 |
| monitors.get | 2402 | 73 | 71 | 108 | 125 | 168 |
| monitors.list | 2402 | 111 | 108 | 151 | 171 | 207 |
api: CPU avg 69% max 79% (100% = one core), RSS avg 412 MB max 416 MB
postgres: CPU avg 258% max 286% (100% = one core), RSS avg 1199 MB max 1225 MB
redis: CPU avg 3% max 4% (100% = one core), RSS avg 9 MB max 9 MB
k6: CPU avg 13% max 16% (100% = one core), RSS avg 59 MB max 62 MB

## api, 100 VUs, 60s
total: 24964 requests, 405.0 req/s, error rate 0.00%, avg 244 ms, median 218 ms, p95 464 ms, p99 588 ms, max 948 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 2355 | 208 | 213 | 286 | 374 | 594 |
| analytics.incidents | 2355 | 366 | 378 | 467 | 506 | 575 |
| analytics.latency | 2355 | 216 | 214 | 293 | 324 | 446 |
| analytics.overview | 2355 | 461 | 437 | 721 | 875 | 948 |
| analytics.uptime | 2355 | 242 | 235 | 342 | 464 | 501 |
| health | 2355 | 98 | 97 | 146 | 187 | 327 |
| incidents.comment | 471 | 185 | 191 | 246 | 268 | 302 |
| incidents.get | 2355 | 366 | 379 | 505 | 604 | 744 |
| incidents.list | 2355 | 195 | 201 | 262 | 303 | 515 |
| monitors.create | 471 | 160 | 162 | 211 | 230 | 258 |
| monitors.delete | 471 | 158 | 160 | 215 | 231 | 282 |
| monitors.get | 2355 | 117 | 116 | 167 | 193 | 218 |
| monitors.list | 2355 | 215 | 218 | 283 | 323 | 392 |
api: CPU avg 73% max 92% (100% = one core), RSS avg 434 MB max 437 MB
postgres: CPU avg 251% max 339% (100% = one core), RSS avg 1242 MB max 1257 MB
redis: CPU avg 3% max 4% (100% = one core), RSS avg 9 MB max 9 MB
k6: CPU avg 13% max 18% (100% = one core), RSS avg 76 MB max 80 MB

## api, 250 VUs, 60s
total: 23841 requests, 373.3 req/s, error rate 0.00%, avg 658 ms, median 552 ms, p95 1526 ms, p99 1896 ms, max 2449 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 2249 | 595 | 580 | 1004 | 1260 | 1578 |
| analytics.incidents | 2249 | 998 | 990 | 1473 | 1565 | 1606 |
| analytics.latency | 2249 | 589 | 584 | 868 | 977 | 1041 |
| analytics.overview | 2249 | 1413 | 1434 | 1951 | 2165 | 2449 |
| analytics.uptime | 2249 | 735 | 695 | 1128 | 1179 | 1217 |
| health | 2249 | 249 | 221 | 412 | 1202 | 1401 |
| incidents.comment | 450 | 315 | 321 | 437 | 559 | 706 |
| incidents.get | 2249 | 1015 | 935 | 1673 | 2062 | 2369 |
| incidents.list | 2249 | 469 | 424 | 843 | 981 | 1240 |
| monitors.create | 450 | 291 | 292 | 395 | 434 | 528 |
| monitors.delete | 450 | 286 | 287 | 410 | 510 | 576 |
| monitors.get | 2249 | 248 | 235 | 377 | 558 | 729 |
| monitors.list | 2249 | 483 | 472 | 705 | 951 | 1281 |
api: CPU avg 77% max 123% (100% = one core), RSS avg 460 MB max 467 MB
postgres: CPU avg 241% max 345% (100% = one core), RSS avg 1265 MB max 1275 MB
redis: CPU avg 3% max 4% (100% = one core), RSS avg 10 MB max 10 MB
k6: CPU avg 13% max 27% (100% = one core), RSS avg 125 MB max 132 MB

