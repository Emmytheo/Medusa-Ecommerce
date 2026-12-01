import { WalletAccount } from "../models/wallet-account";
import { dataSource } from "@medusajs/medusa/dist/loaders/database";
import { Wallet } from "src/models/wallet";
import { In } from "typeorm";
import WalletRepository from "./wallet";
import crypto from "crypto";
import UserRepository from "./user";

export const WalletAccountRepository = dataSource
  .getRepository(WalletAccount)
  .extend({
    async findByCurrencyAndUserId(
      currency: string,
      userId: string
    ): Promise<WalletAccount | undefined> {
      const wallet = await WalletRepository.getWallet(userId);
      if (!wallet) throw new Error("Wallet not found");

      const normalizedCurrency = (currency || "ngn").toLowerCase();
      return (
        (await this.createQueryBuilder("wa")
          .where("wa.wallet_id = :walletId", { walletId: wallet.id })
          .andWhere("LOWER(wa.currency) = :currency", { currency: normalizedCurrency })
          .getOne()) || undefined
      );
    },

    async createAccount(
      userId: string,
      currency: string
    ): Promise<WalletAccount> {
      const wallet = await WalletRepository.createWallet(userId);
      const normalizedCurrency = (currency || "ngn").toLowerCase();

      const account = await this.createQueryBuilder("wa")
        .where("wa.wallet_id = :walletId", { walletId: wallet.id })
        .andWhere("LOWER(wa.currency) = :currency", { currency: normalizedCurrency })
        .getOne();

      if (!account) {
        const new_account = this.create({
          wallet_id: wallet.id,
          currency: normalizedCurrency,
          account_numbers: [await generateUniqueAccountNumberWithRetry(this)],
          balance: 0,
        });
        const wlt_ac = await this.save(new_account);
        const currentTotals =
          wallet.total_balance && typeof wallet.total_balance === "object"
            ? { ...wallet.total_balance }
            : {};
        if (currentTotals[normalizedCurrency] === undefined) {
          currentTotals[normalizedCurrency] = Number(wlt_ac.balance || 0);
          await WalletRepository.update(wallet.id, {
            total_balance: currentTotals,
          });
        }

        if (wlt_ac && wlt_ac.id) return wlt_ac;
      } else {
        const currentTotals =
          wallet.total_balance && typeof wallet.total_balance === "object"
            ? { ...wallet.total_balance }
            : {};
        const accKey = (account.currency || normalizedCurrency).toLowerCase();
        if (currentTotals[accKey] === undefined) {
          currentTotals[accKey] = Number(account.balance || 0);
          await WalletRepository.update(wallet.id, {
            total_balance: currentTotals,
          });
        }
        return account;
      }
    },

    async updateAccountBalance(
      accountId: string,
      amount: number
    ): Promise<void> {
      const account = await this.findOne({ where: { id: accountId } });
      if (!account) throw new Error("Account not found");
      account.balance = Number(
        (parseFloat(String(account.balance || 0)) + parseFloat(amount.toFixed(2))).toFixed(2)
      );
      await this.save(account);
    },
  });

function generateUniqueAccountNumber(): string {
  // Base account number format: 10-digit numeric value
  const prefix = "AC"; // Optional prefix (e.g., for identifying the account type)
  const uniquePart = Date.now().toString().slice(-6); // Last 6 digits of the timestamp
  const randomPart = crypto.randomInt(1000, 9999).toString(); // 4 random digits

  return `${prefix}${uniquePart}${randomPart}`;
}

async function generateUniqueAccountNumberWithRetry(
  repository
): Promise<string> {
  let isUnique = false;
  let accountNumber = "";

  while (!isUnique) {
    accountNumber = generateUniqueAccountNumber();
    const existing = await repository.findOne({
      where: { account_numbers: [accountNumber] },
    });
    if (!existing) isUnique = true;
  }

  return accountNumber;
}

export default WalletAccountRepository;
