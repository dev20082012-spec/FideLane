#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/083d67bdc957058e465ef9b4f5d14d8b67d958f4f1d93374ab2579191e0d78f4/contract';
import startContract from '../../snapshots/083d67bdc957058e465ef9b4f5d14d8b67d958f4f1d93374ab2579191e0d78f4/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/2c81e92ce8b59075166e4e06c889c8cc4790e3fa2cbdc862da2e49f563e1a21b/contract';
import endContract from '../../snapshots/2c81e92ce8b59075166e4e06c889c8cc4790e3fa2cbdc862da2e49f563e1a21b/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  col,
  fn,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'Holding',
        columns: [
          col('accountId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('availableQuantity', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('createdAt', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('reservedQuantity', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('symbol', 'character varying(16)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 16 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Holding',
        index: 'Holding_accountId_idx_cbfb3085',
        columns: ['accountId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Holding',
        index: 'Holding_account_symbol_unique_e777468d',
        columns: ['accountId', 'symbol'],
        extras: { unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Holding',
        foreignKey: {
          name: 'Holding_accountId_fkey',
          columns: ['accountId'],
          references: { schema: 'public', table: 'Account', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
