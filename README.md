# FideLane

### A hand-built trading engine evolving toward T+0 settlement orchestration

FideLane is a financial-infrastructure engineering project that models the journey from order placement to trade execution, with a longer-term goal of coordinating and monitoring the post-trade settlement process.

**The core idea:** an executed trade is not necessarily a settled trade. FideLane is being designed to make that distinction explicit in both its domain model and workflow.

**Backend stack:** Node.js · TypeScript · Express · PostgreSQL · Prisma ORM

---

## Why I built it

A BUY or SELL action is only one part of a securities transaction. Once a trade executes, cash and securities obligations must be fulfilled, instructions must be processed, external confirmations must arrive, and records must reconcile. Shorter settlement windows make these operations more time-sensitive.

FideLane explores a broker-side software layer that can work with existing trading and back-office systems to validate settlement readiness, monitor progress and manage exceptions. It is not designed to replace an exchange, clearing corporation, bank or depository; those institutions remain the authoritative parties for their respective market functions.

## What works today

The current prototype implements a simulated order-to-trade workflow:

- **Order placement and validation** — checks account identity, symbol, side, positive quantity and limit-price input.
- **BUY-side cash reservation** — reserves funds when a buy order is accepted.
- **SELL-side share reservation** — reserves the required shares from the seller's available holding.
- **Matching preview** — searches eligible opposite-side orders for the same symbol, checks price compatibility and applies price-time priority. The endpoint is read-only.
- **Trade execution** — rechecks relevant order/account state, executes one eligible counter-order match, updates fill quantities and statuses, transfers simulated cash and share balances, and creates a trade record.
- **Order lifecycle events** — records status transitions and reasons.
- **Transactional updates** — uses PostgreSQL transactions and row locks around critical financial updates.
- **Health check** — verifies application and database connectivity.

> **Implementation boundary:** execution currently performs an immediate simulated transfer inside the database transaction. It is not yet a separate clearing-and-settlement process and is not connected to a live exchange, bank, clearing corporation or depository.

## The core logic is hand-implemented

FideLane does not use a prebuilt trading or matching engine to make its domain decisions. The application's own TypeScript code implements the key trading rules:

| Hand-built logic | What the code decides |
|---|---|
| Order validation | Whether an order is structurally valid and can be accepted |
| Reservation accounting | How much cash or how many shares must be reserved |
| Price compatibility | Whether a BUY limit can match a SELL limit |
| Price-time priority | Which eligible counter-orders are considered first |
| Partial fills | How much quantity can execute without exceeding either order's remainder |
| Execution pricing | The prototype uses the older order's limit price |
| State transitions | Whether an order remains open, becomes partially filled or becomes filled |
| Balance and holding updates | How simulated buyer/seller positions change after execution |
| Lifecycle events | Which state transition occurred and why |
| Critical update sequencing | How rows are locked and reread before key updates |

Express handles HTTP, PostgreSQL provides persistence and transactions, and Prisma provides the database-access layer. Those tools support the application; they do not implement FideLane's matching rules.

### Matching algorithm — simplified

```text
1. Load the requested order and calculate its remaining quantity.
2. Find opposite-side orders for the same symbol.
3. Exclude the same account and reject incompatible limit prices.
4. For a BUY: sort eligible SELL orders by lowest price, then earliest time.
5. For a SELL: sort eligible BUY orders by highest price, then earliest time.
6. Match min(requested remaining quantity, candidate remaining quantity).
7. Continue until the requested order is filled or eligible liquidity is exhausted.
8. During execution, lock and recheck relevant state before changing records.
```

This is a prototype matching policy, not a claim that every exchange uses the same execution-price rule or market design.

## Architecture

### Current prototype

```mermaid
flowchart TD
    A[API request] --> B[Express routes]
    B --> C[Validation and account lookup]
    C --> D{BUY or SELL?}
    D -->|BUY| E[Reserve cash]
    D -->|SELL| F[Reserve shares]
    E --> G[Create order and event]
    F --> G
    G --> H[Read-only matching preview]
    H --> I[Price-time priority]
    I --> J[Execution transaction]
    J --> K[Update accounts and holdings]
    J --> L[Update order state and fill quantity]
    J --> M[Create trade and lifecycle events]
```

### Intended settlement-oriented architecture

```mermaid
flowchart TD
    A[Broker / trade source] --> B[Trade data integration]
    B --> C[Trade lifecycle]
    C --> D[Clearing obligation intake]
    D --> E[Settlement readiness checks]
    E --> F[Settlement orchestration]
    F --> G[Authorised bank / clearing / depository adapters]
    G --> H[External confirmations]
    H --> I[Reconciliation]
    I --> J{Do records agree?}
    J -->|Yes| K[Confirm settled]
    J -->|No| L[Exception management]
    L --> M[Investigation and corrective workflow]
    M --> I
```

The second diagram is the product direction, not the current implementation. A demo can use clearly labelled simulated adapters; simulated confirmations must never be presented as live financial connectivity.

## Data model

The current database contract contains six principal models:

| Model | Purpose |
|---|---|
| `User` | Demo user identity |
| `Account` | Currency account and available/reserved cash balances |
| `Order` | Side, symbol, quantity, limit price, fill quantity and status |
| `OrderEvent` | Order status transitions and reasons |
| `Trade` | Executed match linking buy and sell orders |
| `Holding` | Available and reserved share quantities by account and symbol |

The future settlement workflow will need additional records for clearing obligations, settlement instructions, external confirmations, reconciliation breaks, exception cases and a double-entry ledger.

## Engineering decisions

**Money arithmetic:** monetary input is parsed into integer minor units for calculations instead of relying on floating-point arithmetic.

**Atomic execution:** order, account, holding, trade and event changes are grouped in a database transaction so related updates commit or roll back together.

**Revalidation under locks:** execution does not blindly trust an earlier match preview; it rechecks relevant state while holding database locks.

**Preview versus action:** matching preview is read-only; execution is a separate state-changing operation.

These are correctness measures in a learning prototype, not proof of production readiness. Further testing is needed for race conditions, idempotency, retries, cross-account self-trading, concurrent order-book changes and failure recovery.

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Application and database health |
| `POST` | `/api/orders` | Validate and place an order; reserve cash or shares |
| `GET` | `/api/orders/:orderId/matches` | Preview possible matches without executing |
| `POST` | `/api/orders/:orderId/execute` | Execute one eligible counter-order match |

Example BUY request:

```http
POST /api/orders
Content-Type: application/json
```

```json
{
  "email": "bob@fidelane.demo",
  "symbol": "
