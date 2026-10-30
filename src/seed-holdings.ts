import "dotenv/config";
import { db } from "./prisma/db.js";
async function main() {
    const user = await db.orm.public.User
        .where({ email: "carol@fidelane.demo" })
        .first();

    if (!user) {
        throw new Error("carol not found. Run the exist5ing seed first...");
    }

    const account = await db.orm.public.Account
        .where({ userId: user.id })
        .first();

    if (!account) {
        throw new Error("Carol's account was not found...");
    }

    const existingHolding = await db.orm.public.Holding
        .where({ accountId: account.id, symbol: "INFY" })
        .first();

    if (existingHolding) {
        console.log(
            `INFY holding already exists: ${existingHolding.availableQuantity} available, ` +
            `${existingHolding.reservedQuantity} reserved. No changes made.`,
        );
        return;
    }

    const holding = await db.orm.public.Holding.create({
        accountId: account.id,
        symbol: "INFY",
        availableQuantity: 50,
        reservedQuantity: 0,
    });

    console.log(
        `Carol | INFY | ${holding.availableQuantity} shares available | ` +
        `${holding.reservedQuantity} reserved`,
    );
}

main()
    .catch((error) => {
        console.error("Holdings seed failed:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await db.close();
    });