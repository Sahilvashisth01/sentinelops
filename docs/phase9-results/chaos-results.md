
## Redis stopped for 20 s
checks per 5 s window (expected ~300): 284 283 27 404 200 600 600
duplicate execution ids: 0; incidents opened for these healthy monitors: 0
worker readiness during: 200 {"status":"UP"}
API readiness during: 200 {"status":"UP"}

## worker SIGKILL, restarted 10 s later
checks per 5 s window (expected ~300): 600 600 600 600
duplicate execution ids: 0; incidents opened for these healthy monitors: 0

## PostgreSQL stopped for 15 s
checks per 5 s window (expected ~300): 600 600 66 534 63 537 14 556
duplicate execution ids: 0; incidents opened for these healthy monitors: 0
API readiness during: 503 {"status":"DOWN"}
worker readiness 5 s after restart: 200 {"status":"UP"}

## PostgreSQL connections exhausted for 15 s
checks per 5 s window (expected ~300): 600 600 581 19 573 27 238
duplicate execution ids: 0; incidents opened for these healthy monitors: 0
held 75 connections; 40 API reads during exhaustion -> {"200":40} (login ok)
after release: API readiness 200

## API SIGKILL during requests, restarted 5 s later
checks per 5 s window (expected ~300): 286 600 600
duplicate execution ids: 0; incidents opened for these healthy monitors: 0
API during: unreachable (ECONNRESET)
API ready again 0.6 s after restart command: 200 {"status":"UP"}
