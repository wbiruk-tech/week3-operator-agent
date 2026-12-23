/**
 * Friday SimHours Market Week Operator Adapter Stub.
 *
 * IMPORTANT:
 * Do NOT invent endpoint URLs, tool names, schemas, credentials, or auth headers.
 * Every method explicitly refuses execution with `UnverifiedContractError` until
 * the live Friday Market Week contract is inspected and verified.
 */

export class UnverifiedContractError extends Error {
  constructor(method: string) {
    super(
      `SimHours Friday Operator Contract is not verified yet (called "${method}"). ` +
        `Inspect the live Friday contract first, then replace this stub with the verified adapter.`
    );
    this.name = 'UnverifiedContractError';
  }
}

export interface SimHoursOperatorAdapter {
  checkHealth(): Promise<never>;
  checkContract(): Promise<never>;
  pollMarketEvents(): Promise<never>;
  sendMarketReply(payload: unknown): Promise<never>;
  submitPilot(payload: unknown): Promise<never>;
}

export class SimHoursOperatorStub implements SimHoursOperatorAdapter {
  async checkHealth(): Promise<never> {
    throw new UnverifiedContractError('checkHealth');
  }

  async checkContract(): Promise<never> {
    throw new UnverifiedContractError('checkContract');
  }

  async pollMarketEvents(): Promise<never> {
    throw new UnverifiedContractError('pollMarketEvents');
  }

  async sendMarketReply(_payload: unknown): Promise<never> {
    throw new UnverifiedContractError('sendMarketReply');
  }

  async submitPilot(_payload: unknown): Promise<never> {
    throw new UnverifiedContractError('submitPilot');
  }
}
