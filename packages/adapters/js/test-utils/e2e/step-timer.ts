import { StepResult } from "./types";

export class StepTimer {
  private startTimes: Map<string, number> = new Map();
  private results: StepResult[] = [];

  start(stepName: string): void {
    this.startTimes.set(stepName, Date.now());
  }

  stop(stepName: string): StepResult {
    const startTime = this.startTimes.get(stepName);
    if (startTime === undefined) {
      throw new Error(`Step "${stepName}" was never started`);
    }
    const durationMs = Date.now() - startTime;
    const result: StepResult = {
      name: stepName as StepResult["name"],
      passed: true,
      durationMs,
    };
    this.startTimes.delete(stepName);
    this.results.push(result);
    return result;
  }

  getSummary(): StepResult[] {
    return [...this.results];
  }
}
