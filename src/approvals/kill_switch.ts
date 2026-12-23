import fs from 'node:fs';
import path from 'node:path';

export interface KillSwitchState {
  engaged: boolean;
  reason?: string;
  engagedBy?: string;
  changedAt?: string;
}

/**
 * File-backed kill switch (Rule R12).
 * Persists across process restarts so halting never resets silently on reboot.
 */
export class KillSwitch {
  private cached: KillSwitchState | null = null;

  constructor(private readonly filePath: string) {}

  private readFromDisk(): KillSwitchState {
    if (!fs.existsSync(this.filePath)) {
      return { engaged: false };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<KillSwitchState>;
      return {
        engaged: parsed.engaged !== false,
        reason: parsed.reason,
        engagedBy: parsed.engagedBy,
        changedAt: parsed.changedAt
      };
    } catch {
      // Fail-closed: if the kill-switch file exists and is unreadable/corrupted, stay halted.
      return { engaged: true, reason: 'Kill switch file exists but could not be parsed (fail-closed).' };
    }
  }

  status(): KillSwitchState {
    // Always verify file existence so external writes engage immediately within milliseconds.
    this.cached = this.readFromDisk();
    return this.cached;
  }

  isEngaged(): boolean {
    return this.status().engaged;
  }

  engage(reason: string, engagedBy = 'alex-rivera'): KillSwitchState {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const state: KillSwitchState = {
      engaged: true,
      reason,
      engagedBy,
      changedAt: new Date().toISOString()
    };
    fs.writeFileSync(this.filePath, JSON.stringify(state, null, 2), 'utf8');
    this.cached = state;
    return state;
  }

  resume(resumedBy = 'alex-rivera'): KillSwitchState {
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
    }
    const state: KillSwitchState = {
      engaged: false,
      engagedBy: resumedBy,
      changedAt: new Date().toISOString()
    };
    this.cached = state;
    return state;
  }
}
