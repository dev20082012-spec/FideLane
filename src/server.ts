import "dotenv/config";
import express from "express";
import { db } from "./prisma/db.js";

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.use(express.json());

function parseMoneyToCents(value: unknown): bigint | null {
    if (
        typeof value !== "string" ||
        !/^\d{1,16}(?:\.\d{1,2})?$/.test(value)
    ) {
        return null;
    }

    const [whole, fraction = ""] = value.split(".");
    if (!whole) return null;
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

function centsToMoney(cents: bigint): string {
    const whole = cents / 100n;
    const fraction = (cents % 100n).toString().padStart(2, "0");

    return `${whole}.${fraction}`;
}

app.get("/health", async (_req, res) => {
    try {
        await db.orm.public.User.first();

        res.json({
            status: "ok",
            database: "connected",
            orm: "Prisma 8",
        });
    } catch (error) {
        console.log("Health checked failed:", error);
        res.status(503).json({ status: "error", database: "down", orm: "error" });
    }
});

app.post("/api/orders", async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;

    const email = body?.email;
    const symbol = body?.symbol;
    const side = body?.side;
    const quantity = body?.quantity;
    const limitPrice = body?.limitPrice;

    if (
        typeof email !== "string" ||
        typeof symbol !== "string" ||
        !/^[A-Za-z0-9._-]{1,16}$/.test(symbol) ||
        (side !== "BUY" && side !== "SELL") ||
        typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 || quantity > 2_147_483_647 ||
        typeof limitPrice !== "string"
    ) {
        return res.status(400).json({
            error: "Invalid order input",
            example: {
                email: "alice@fidelane.demo",
                symbol: "INFY",
                side: "BUY",
                quantity: 10,
                limitPrice: "1500.00"
            },
        });
    }

    const priceCents = parseMoneyToCents(limitPrice);

    if (priceCents === null || priceCents <= 0n) {
        return res.status(400).json({
            error: "limitPrice must be a positive amount with at most 2 decimals",
        });
    }

    const totalCents = priceCents * BigInt(quantity);
    const maxCents = 999_999_999_999_999_999n;

    if (totalCents > maxCents) {
        return res.status(400).json({ error: "Order value is too large" });
    }

    try {
        const result = await db.transaction(async (tx) => { // database works happens here, all the upper things are checking for the errors in user information and also calculating the totalcents parts 
            const user = await tx.orm.public.User
                .where({ email })
                .first();

            if (!user) {
                return { error: "USER_NOT_FOUND" as const };
            }

            const initialAccount = await tx.orm.public.Account
                .where({ userId: user.id })
                .first();

            if (!initialAccount) {
                return { error: "ACCOUNT_NOT_FOUND" as const };
            }

            //Lock the account row until this transaction finishes...
            const lockQuery = tx.sql.public.Account // tx.sql is used instead of tx.orm because the high-level ORM interface does not support row-level locking (FOR UPDATE)
                .select("id")
                .where((f, fns) => fns.eq(f.id, initialAccount.id))
                .forUpdate()
                .build();

            await tx.query(lockQuery);

            // Read the balance again after acquiring the lock...
            const account = await tx.orm.public.Account
                .where({ id: initialAccount.id })
                .first();

            if (!account) {
                return { error: "ACCOUNT_NOT_FOUND" as const };
            }

            let reservedAmount = "0.00";

            //Buy orders reserve cash. sell-share reservation is not 
            // implemented yet because this MVP has no holdings model.
            if (side === "BUY") {
                const availableCents = parseMoneyToCents(
                    String(account.availableBalance),
                );

                const reservedCents = parseMoneyToCents(
                    String(account.reservedBalance),
                );

                if (availableCents === null || reservedCents === null) {
                    throw new Error("Account contains an invalid balance");
                }
                if (availableCents < totalCents) {
                    return { error: "INSUFFICIENT_FUNDS" as const };
                }

                reservedAmount = centsToMoney(totalCents);

                const updatedAccount = await tx.orm.public.Account
                    .where({ id: account.id })
                    .update({
                        availableBalance: centsToMoney(availableCents - totalCents),
                        reservedBalance: centsToMoney(reservedCents + totalCents),
                    });

                if (!updatedAccount) {
                    throw new Error("Account balance update failed");
                }
            } else {
                const initialHolding = await tx.orm.public.Holding
                    .where({
                        accountId: account.id,
                        symbol: symbol.toUpperCase(),
                    })
                    .first();

                if (!initialHolding) { return { error: "INSUFFICIENT_SHARES" as const } };

                const holdingLockQuery = tx.sql.public.Holding
                    .select("id")
                    .where((f, fns) => fns.eq(f.id, initialHolding.id,))
                    .forUpdate()
                    .build();

                await tx.query(holdingLockQuery);

                const holding = await tx.orm.public.Holding
                    .where({ id: initialHolding.id })
                    .first();

                if (!holding || holding.availableQuantity < quantity) {
                    return { error: "INSUFFICIENT_SHARES" as const };
                }

                const updateHolding = await tx.orm.public.Holding
                    .where({ id: holding.id })
                    .update({
                        availableQuantity: holding.availableQuantity - quantity,
                        reservedQuantity: holding.reservedQuantity + quantity,
                    });

                if (!updateHolding) {
                    throw new Error("Holding reservation failed");
                }
            }

            // CREATE THE ORDER IN CREATED STATE...
            const order = await tx.orm.public.Order.create({
                accountId: account.id,
                symbol: symbol.toUpperCase(),
                side,
                quantity,
                filledQuantity: 0,
                limitPrice: centsToMoney(priceCents),
                reservedAmount,
            });

            // TRanSITION it to open.
            const openedOrder = await tx.orm.public.Order
                .where({ id: order.id })
                .update({ status: "OPEN" });

            if (!openedOrder) {
                throw new Error("Could not open order");
            }

            //RECORD THE TRANSITION IN THE AUDIT history
            await tx.orm.public.OrderEvent.create({
                orderId: order.id,
                fromStatus: "CREATED",
                toStatus: "OPEN",
                reason: "Order accepted",
            });
            return { order: openedOrder };
        });

        if ("error" in result) {
            const statusCode =
                result.error === "INSUFFICIENT_FUNDS" ||
                    result.error === "INSUFFICIENT_SHARES"
                    ? 409 : 404;

            return res.status(statusCode).json({
                error: result.error,
            });
        }

        return res.status(201).json({
            message: "Order placed successfully",
            order: result.order,
        });
    } catch (error) {
        console.error("Order creation failed:", error);

        return res.status(500).json({
            error: "Internal Server Error",
            details: error instanceof Error ? error.message : String(error),
        });
    }
});

app.get("/api/orders/:orderId/matches", async (req, res) => {
    try {
        const orderId = req.params.orderId;

        // 1 find the order we wabt to check....
        const order = await db.orm.public.Order
            .where({ id: orderId })
            .first()

        if (!order) {
            return res.status(404).json({
                error: "ORDER_NOT_FOUND",
            });
        }

        // 2. only open orders can be matched.
        if (
            order.status !== "OPEN" &&
            order.status !== "PARTIALLY_FILLED"
        ) {
            return res.status(409).json({
                error: "ORDER_NOT_OPEN",
            });
        }

        const remainingQuantity = order.quantity - order.filledQuantity;

        if (remainingQuantity <= 0) {
            return res.status(409).json({
                error: "NO_REMAINING_QUANTITY",
            });
        }

        // 3. find compatible orderd on the opposite side 
        let candidates;

        if (order.side === "BUY") {
            candidates = await db.orm.public.Order
                .where({
                    symbol: order.symbol,
                    side: "SELL",
                })
                .where((o) => o.status.in(["OPEN", "PARTIALLY_FILLED"]))
                .where((o) => o.limitPrice.lte(order.limitPrice))
                .where((o) => o.accountId.neq(order.accountId))
                .orderBy([
                    (o) => o.limitPrice.asc(),
                    (o) => o.createdAt.asc(),
                ])
                .all();
        } else {
            candidates = await db.orm.public.Order
                .where({
                    symbol: order.symbol,
                    side: "BUY",
                })
                .where((o) => o.status.in(["OPEN", "PARTIALLY_FILLED"]))
                .where((o) => o.limitPrice.gte(order.limitPrice))
                .where((o) => o.accountId.neq(order.accountId))
                .orderBy([
                    (o) => o.limitPrice.desc(),
                    (o) => o.createdAt.asc()
                ])
                .all();
        }

        // 4. calculate the quantity that could match...
        const matches = [];
        let quantityLeftToMatch = remainingQuantity;
        for (const candidate of candidates) {
            // stop when the current order is completely matched...
            if (quantityLeftToMatch <= 0) {
                break;
            }

            // Calculate the shares remaining in this canditate order.
            const candidateRemaining = candidate.quantity - candidate.filledQuantity;

            //Skip orders that have no shares left....
            if (candidateRemaining <= 0) {
                continue;
            }

            // Never match more shares than either order has available
            const matchQuantity = Math.min(
                quantityLeftToMatch,
                candidateRemaining
            );

            //Determine which order is older for our prototype's
            // Execution-Price policy...
            const currentOrderIsOlder =
                new Date(order.createdAt).getTime() <=
                new Date(candidate.createdAt).getTime();

            // Add this potential match to the preview...
            matches.push({
                orderId: candidate.id,
                side: candidate.side,
                limitPrice: candidate.limitPrice,
                remainingQuantity: candidateRemaining,
                matchQuantity,
                executionPrice: currentOrderIsOlder
                    ? order.limitPrice : candidate.limitPrice,
            });

            //Reduce the quantity that can still be matched...
            quantityLeftToMatch -= matchQuantity;
        }
        // Return the matching preview without executing trades.
        return res.json({
            orderId: order.id,
            symbol: order.symbol,
            side: order.side,
            remainingQuantity,
            matches,
            message: "Preview only. No trade was executed.",
        });

    } catch (error) {
        console.error("Matching preview failed:", error);

        return res.status(500).json({
            error: "Internal Server Error",
        });
    }
});

app.post("/api/orders/:orderId/execute", async (req, res) => {

    try {
        const requestedOrderId = req.params.orderId;

        const result = await db.transaction(async (tx) => {
            //1. find the order that we want to execute.
            const initialOrder = await tx.orm.public.Order
                .where({ id: requestedOrderId })
                .first();

            if (!initialOrder) {
                return { error: "ORDER_NOT_FOUND" as const };
            }

            if (
                initialOrder.status !== "OPEN" &&
                initialOrder.status !== "PARTIALLY_FILLED"
            ) {
                return { error: "ORDER_NOT_OPEN" as const };
            }

            const initialRemaining = initialOrder.quantity - initialOrder.filledQuantity;

            if (initialRemaining <= 0) {
                return { error: "NO_REMAINING_QUANTITY" as const };
            }

            //2. find compatible orders on the opposite side.
            let candidates;

            if (initialOrder.side === "BUY") {
                candidates = await tx.orm.public.Order
                    .where({
                        symbol: initialOrder.symbol,
                        side: "SELL",
                    })
                    .where((o) => o.status.in(["OPEN", "PARTIALLY_FILLED"]))
                    .where((o) => o.limitPrice.lte(initialOrder.limitPrice))
                    .where((o) => o.accountId.neq(initialOrder.accountId))
                    .orderBy([
                        (o) => o.limitPrice.asc(),
                        (o) => o.createdAt.asc(),
                    ])
                    .all();
            } else {
                candidates = await tx.orm.public.Order
                    .where({
                        symbol: initialOrder.symbol,
                        side: "BUY",
                    })
                    .where((o) => o.status.in(["OPEN", "PARTIALLY_FILLED"]))
                    .where((o) => o.limitPrice.gte(initialOrder.limitPrice))
                    .where((o) => o.accountId.neq(initialOrder.accountId))
                    .orderBy([
                        (o) => o.limitPrice.desc(),
                        (o) => o.createdAt.asc(),
                    ])
                    .all();
            }

            const candidateSnapshot = candidates.find(
                (candidate) => candidate.quantity > candidate.filledQuantity
            );

            if (!candidateSnapshot) {
                return { error: "NO_MATCH" as const };
            }

            //3. Lock both ORders in a consistent order.
            const orderIds = [
                initialOrder.id,
                candidateSnapshot.id,
            ].sort();

            for (const id of orderIds) {
                const orderLockQuery = tx.sql.public.Order
                    .select("id")
                    .where((f, fns) => fns.eq(f.id, id))
                    .forUpdate()
                    .build();
                await tx.query(orderLockQuery);
            }

            //Read both orders again after locking...
            const order = await tx.orm.public.Order
                .where({ id: initialOrder.id })
                .first();

            const candidate = await tx.orm.public.Order
                .where({ id: candidateSnapshot.id })
                .first();

            if (!order || !candidate) {
                return { error: "ORDER_NOT_FOUND" as const };
            }

            if (
                (order.status !== "OPEN" && order.status !== "PARTIALLY_FILLED") || (candidate.status !== "OPEN" && candidate.status !== "PARTIALLY_FILLED")
            ) {
                return { error: "ORDER_CHANGED_RETRY" as const };
            }

            // 4. Recheck quantities and matching conditions.
            const orderRemaining = order.quantity - order.filledQuantity;
            const candidateRemaining = candidate.quantity - candidate.filledQuantity;

            if (orderRemaining <= 0 || candidateRemaining <= 0) {
                return { error: "NO_REMAINING_QUANTITY" as const };
            }

            if (
                order.symbol !== candidate.symbol || order.side === candidate.side || order.accountId === candidate.accountId
            ) {
                return { error: "NO_MATCH" as const };
            }

            const orderPriceCents = parseMoneyToCents(
                String(order.limitPrice)
            );

            const candidatePriceCents = parseMoneyToCents(
                String(candidate.limitPrice)
            );

            if (orderPriceCents === null || candidatePriceCents === null) {
                throw new Error("AN order has an invalid limit price");
            }

            const buyOrder = order.side === "BUY" ? order : candidate;
            const sellOrder = order.side === "SELL" ? order : candidate;
            const buyLimitPriceCents = parseMoneyToCents(String(buyOrder.limitPrice));
            const sellLimitPriceCents = parseMoneyToCents(String(sellOrder.limitPrice));

            if (buyLimitPriceCents === null || sellLimitPriceCents === null) {
                throw new Error("An order has an invalid limit Price");
            }

            if (buyLimitPriceCents < sellLimitPriceCents) {
                return { error: "NO_MATCH" as const };
            }

            const matchQuantity = Math.min(
                orderRemaining,
                candidateRemaining
            );

            //5. apply the prototype's execution-price policy;
            // the older order's limit price determines the trade price.
            const currentOrderIsOlder =
                new Date(order.createdAt).getTime() <=
                new Date(candidate.createdAt).getTime();

            const executionPriceCents = currentOrderIsOlder ? orderPriceCents : candidatePriceCents;

            if (
                executionPriceCents < sellLimitPriceCents || executionPriceCents > buyLimitPriceCents
            ) {
                return { error: "PRICE_INCOMPATIBLE" as const };
            }

            const tradeValueCents = executionPriceCents * BigInt(matchQuantity);

            // A BUY order reserves money at its own limit price.
            const buyerReserveForFillCents = buyLimitPriceCents * BigInt(matchQuantity);
            const buyerOrderReserveCents = parseMoneyToCents(String(buyOrder.reservedAmount));

            if (buyerOrderReserveCents === null) {
                throw new Error("BUY order has an invalid reserve amount");
            }

            // v erify the remaining BUY order reserve is consistent
            const buyerRemaining = buyOrder.quantity - buyOrder.filledQuantity;
            const expectedBuyerReserveCents = buyLimitPriceCents * BigInt(buyerRemaining);

            if (buyerOrderReserveCents !== expectedBuyerReserveCents) {
                return { error: "BUY_RESERVE_MISMATCH" as const };
            }

            // 6. lock the both accounts in a consistent order.
            const accountIds = [
                buyOrder.accountId,
                sellOrder.accountId,
            ].sort();

            for (const accountId of accountIds) {
                const accountLockQuery = tx.sql.public.Account
                    .select("id")
                    .where((f, fns) => fns.eq(f.id, accountId))
                    .forUpdate()
                    .build();

                await tx.query(accountLockQuery);
            }

            const buyerAccount = await tx.orm.public.Account
                .where({ id: buyOrder.accountId })
                .first();

            const sellerAccount = await tx.orm.public.Account
                .where({ id: sellOrder.accountId })
                .first();

            if (!buyerAccount || !sellerAccount) {
                return { error: "ACCOUNT_NOT_FOUND" as const };
            }
            if (buyerAccount.currency !== sellerAccount.currency) {
                return { error: "CURRENCY_MISMATCH" as const };
            }

            const buyerAvailableCents = parseMoneyToCents(String(buyerAccount.availableBalance));
            const buyerReserveCents = parseMoneyToCents(String(buyerAccount.reservedBalance));
            const sellerAvailableCents = parseMoneyToCents(String(sellerAccount.availableBalance));

            if (
                buyerAvailableCents === null || buyerReserveCents === null || sellerAvailableCents === null
            ) {
                throw new Error("An account contains an invalid balance");
            }

            if (buyerReserveCents < buyerReserveForFillCents) {
                return { error: "INSUFFICIENT_RESERVED_BUY_CASH" as const };
            }

            if (tradeValueCents > buyerReserveForFillCents) {
                return { error: "PRICE_INCOMPATIBLE" as const };
            }

            // 7 calculate cash movements.
            // any difference between the buy limit price and execution 
            // price goes back to the buyer's available balance.
            const priceImprovementCents = buyerReserveForFillCents - tradeValueCents;
            const newBuyerAvailableCents = buyerAvailableCents + priceImprovementCents;
            const newBuyerReservedCents = buyerReserveCents - buyerReserveForFillCents;
            const newSellerAvailableCents = sellerAvailableCents + tradeValueCents;

            const maxCents = 999_999_999_999_999_999n;

            if (newBuyerAvailableCents > maxCents || newSellerAvailableCents > maxCents) {
                return { error: "ACCOUNT_BALANCE_LIMIT" as const };
            }

            // 8. find the seller's reserved shares and the buyer's holding.
            const innitialSellerHolding = await tx.orm.public.Holding
                .where({
                    accountId: sellerAccount.id,
                    symbol: order.symbol,
                })
                .first();

            if (!innitialSellerHolding) {
                return { error: "SELL_HOLDING_NOT_FOUND" as const };
            }

            const initialBuyerHolding = await tx.orm.public.Holding
                .where({
                    accountId: buyerAccount.id,
                    symbol: order.symbol,
                })
                .first();

            //Lock any existing holding rows in a consistent order.
            const holdingIds = [
                innitialSellerHolding.id,
                ...(initialBuyerHolding ? [initialBuyerHolding.id] : []),
            ].sort();

            for (const id of holdingIds) {
                const holdingLockQuery = tx.sql.public.Holding
                    .select("id")
                    .where((f, fns) => fns.eq(f.id, id))
                    .forUpdate()
                    .build();

                await tx.query(holdingLockQuery);
            }

            const sellerHolding = await tx.orm.public.Holding
                .where({ id: innitialSellerHolding.id })
                .first();

            const buyerHolding = await tx.orm.public.Holding
                .where({
                    accountId: buyerAccount.id,
                    symbol: order.symbol,
                })
                .first();

            if (!sellerHolding || sellerHolding.reservedQuantity < matchQuantity) {
                return { error: "SELL_SHARES_NOT_RESERVED" as const };
            }

            if (buyerHolding && buyerHolding.availableQuantity + matchQuantity > 2_147_483_647) {
                return { error: "HOLDING_QUANTITY_LIMIT" as const };
            }

            //9. Transfer the cash.
            const updatedBuyerAccount = await tx.orm.public.Account
                .where({ id: buyerAccount.id })
                .update({
                    availableBalance: centsToMoney(newBuyerAvailableCents),
                    reservedBalance: centsToMoney(newBuyerReservedCents),
                });

            const updatedSellerAccount = await tx.orm.public.Account
                .where({ id: sellerAccount.id })
                .update({
                    availableBalance: centsToMoney(newSellerAvailableCents),
                });

            if (!updatedBuyerAccount || !updatedSellerAccount) {
                throw new Error("Account balance update failed");
            }

            //10. transfer the shares.
            // the seller's shares were already reserved when the order was accepted, so reduce reservedQuantity here...
            const updatedSellerHolding = await tx.orm.public.Holding
                .where({ id: sellerHolding.id })
                .update({
                    reservedQuantity: sellerHolding.reservedQuantity - matchQuantity,
                });

            if (!updatedSellerHolding) {
                throw new Error("Seller holding update failed");
            }

            // credit the buyer with the shares acquired
            if (buyerHolding) {
                const updatedBuyerHolding = await tx.orm.public.Holding
                    .where({ id: buyerHolding.id })
                    .update({
                        availableQuantity: buyerHolding.availableQuantity + matchQuantity,
                    });

                if (!updatedBuyerHolding) {
                    throw new Error("Buyer holding update failed");
                }
            } else {
                await tx.orm.public.Holding.create({
                    accountId: buyerAccount.id,
                    symbol: order.symbol,
                    availableQuantity: matchQuantity,
                    reservedQuantity: 0,
                });
            }

            // 11. Update both orders' filled quantities and statuses.
            const newBuyFilledQuantity = buyOrder.filledQuantity + matchQuantity;
            const newSellFilledQuantity = sellOrder.filledQuantity + matchQuantity;
            const newBuyStatus = newBuyFilledQuantity >= buyOrder.quantity ? "FILLED" : "PARTIALLY_FILLED";
            const newSellStatus = newSellFilledQuantity >= sellOrder.quantity ? "FILLED" : "PARTIALLY_FILLED";

            const updatedBuyOrder = await tx.orm.public.Order
                .where({ id: buyOrder.id })
                .update({
                    filledQuantity: newBuyFilledQuantity,
                    status: newBuyStatus,
                    reservedAmount: centsToMoney(
                        buyerOrderReserveCents - buyerReserveForFillCents
                    ),
                });

            const updatedSellOrder = await tx.orm.public.Order
                .where({ id: sellOrder.id })
                .update({
                    filledQuantity: newSellFilledQuantity,
                    status: newSellStatus,
                });

            if (!updatedBuyOrder || !updatedSellOrder) {
                throw new Error("Order update failed");
            }

            // 12 RECORD THE ACTUAL TRADE>>>
            const trade = await tx.orm.public.Trade.create({
                symbol: order.symbol,
                buyOrderId: buyOrder.id,
                sellOrderId: sellOrder.id,
                quantity: matchQuantity,
                price: centsToMoney(executionPriceCents),
            });

            // 13. RECORD THE EXECUTION IN THE BOTH ORDER HISTORIES...
            const reason = `Trade executed: ${matchQuantity} shares at ` + `${centsToMoney(executionPriceCents)}`;
            await tx.orm.public.OrderEvent.create({
                orderId: buyOrder.id,
                fromStatus: buyOrder.status,
                toStatus: newBuyStatus,
                reason,
            });

            await tx.orm.public.OrderEvent.create({
                orderId: sellOrder.id,
                fromStatus: sellOrder.status,
                toStatus: newSellStatus,
                reason,
            });

            return {
                trade,
                buyOrder: updatedBuyOrder,
                sellOrder: updatedSellOrder,
            };
        });

        if ("error" in result) {
            const statusCode = result.error === "ORDER_NOT_FOUND" || result.error === "ACCOUNT_NOT_FOUND" ? 404 : 409;

            return res.status(statusCode).json({ error: result.error, });
        }

        return res.status(201).json({
            message: "Trade executed successfully",
            trade: result.trade,
            buyOrder: result.buyOrder,
            sellOrder: result.sellOrder,
        });
    } catch (error) {
        console.error("Trade execution failed:", error);

        return res.status(500).json({
            error: "Internal sever error",
        });
    }

});

// Start the server outside the route handler.
app.listen(port, () => {
    console.log(`FideLANE running at http://localhost:${port}`);
});