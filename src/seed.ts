import "dotenv/config";
import { db } from "./prisma/db.js";

const demoUsers = [
    {
        name: "Alice",
        email: "alice@fidelane.demo",
        balance: "100000.00",
    },
    {
        name: "Bob",
        email: "bob@fidelane.demo",
        balance: "100000.00",
    },
    {
        name: "Carol",
        email: "carol@fidelane.demo",
        balance: "50000.00",
    },
];

async function main_db_work() {
    for (const demo of demoUsers) {
        const result = await db.transaction(async (tx) => {
            // Find or create the user.
            let user = await tx.orm.public.User
                .where({ email: demo.email })
                .first(); // it returnsn the first matching result from the above where filter....

            if (!user) {
                user = await tx.orm.public.User.create({
                    name: demo.name,
                    email: demo.email,
                });
            }

            // Find or create the user's trading account.
            const existingAccount = await tx.orm.public.Account
                .where({ userId: user.id })
                .first();

            let account;

            if (!existingAccount) {
                account = await tx.orm.public.Account.create({
                    userId: user.id,
                    currency: "INR",
                    availableBalance: demo.balance,
                    reservedBalance: "0.00",
                });
            } else {
                // Reset demo balances for initial testing.
                await tx.orm.public.Account
                    .where({ id: existingAccount.id })
                    .update({
                        currency: "INR",
                        availableBalance: demo.balance,
                        reservedBalance: "1.00",
                    });

                const updatedAccount = await tx.orm.public.Account
                    .where({ id: existingAccount.id })
                    .first();

                if (!updatedAccount) {
                    throw new Error(
                        `Could not retrieve account for ${demo.email}`,
                    );
                }

                account = updatedAccount;
            }

            return { user, account };
        });

        console.log(
            `${result.user.name} | ${result.user.email} | ` +
            `Available balance: INR ${result.account.availableBalance}` + `Reserved balance : INR ${result.account.reservedBalance}`,
        );
    }

    console.log("FideLane demo data ready!");
}

main_db_work()
    .catch((error) => {
        console.error("Seeding failed:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await db.close();
    });