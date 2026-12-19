import { Address, xdr } from "@stellar/stellar-sdk";
import { hexToBytes32 } from "@veritag/sdk";
import type { BackendConfig } from "../config.js";
import type { Repository } from "../db/repository.js";
import type { SorobanTransactionService } from "./soroban-tx.js";

export interface TtlSweepReport {
  batchesChecked: number;
  unitsChecked: number;
  batchesBumped: number;
  unitsBumped: number;
  lastSweepAt: string;
}

/**
 * Background and on-demand worker that extends Soroban persistent storage TTLs
 * for active batches (`bump_batch_ttl`) and active units (`bump_unit_ttl`).
 */
export class TtlMaintenanceWorker {
  private readonly config: BackendConfig;
  private readonly repo: Repository;
  private readonly sorobanTx: SorobanTransactionService;
  private timer: NodeJS.Timeout | null = null;
  private lastReport: TtlSweepReport | null = null;

  constructor(params: {
    config: BackendConfig;
    repo: Repository;
    sorobanTx: SorobanTransactionService;
  }) {
    this.config = params.config;
    this.repo = params.repo;
    this.sorobanTx = params.sorobanTx;
  }

  getLastReport(): TtlSweepReport | null {
    return this.lastReport;
  }

  async runSweep(): Promise<TtlSweepReport> {
    let batchesChecked = 0;
    let batchesBumped = 0;
    let batchOffset = 0;
    while (true) {
      const page = await this.repo.listAllBatches({ limit: 100, offset: batchOffset }, { recalled: false });
      batchesChecked += page.items.length;
      for (const batch of page.items) {
        try {
          await this.sorobanTx.relayContractCall({
            contractId: this.config.registryContractId,
            method: "bump_batch_ttl",
            args: [
              Address.fromString(batch.brand).toScVal(),
              xdr.ScVal.scvBytes(hexToBytes32(batch.batchId)),
            ],
          });
          batchesBumped++;
        } catch {
          // Continue sweeping remaining batches
        }
      }
      if (!page.hasMore) break;
      batchOffset += page.items.length;
    }

    let unitsChecked = 0;
    let unitsBumped = 0;
    let unitOffset = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    while (true) {
      const page = await this.repo.listAllUnits({ limit: 100, offset: unitOffset }, { status: "Active" });
      unitsChecked += page.items.length;
      for (const unit of page.items) {
        if (unit.warrantyExpiry < nowSec) continue;
        try {
          await this.sorobanTx.relayContractCall({
            contractId: this.config.registryContractId,
            method: "bump_unit_ttl",
            args: [xdr.ScVal.scvBytes(hexToBytes32(unit.unitId))],
          });
          unitsBumped++;
        } catch {
          // Continue sweeping remaining units
        }
      }
      if (!page.hasMore) break;
      unitOffset += page.items.length;
    }

    const report: TtlSweepReport = {
      batchesChecked,
      unitsChecked,
      batchesBumped,
      unitsBumped,
      lastSweepAt: new Date().toISOString(),
    };
    this.lastReport = report;
    return report;
  }

  start(intervalMs = 3_600_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runSweep();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
