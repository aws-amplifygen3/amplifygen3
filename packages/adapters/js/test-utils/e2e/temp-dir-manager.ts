import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

export class TempDirManager {
  private trackedDirs: Set<string> = new Set();

  async create(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    this.trackedDirs.add(dir);
    return dir;
  }

  async cleanup(dir: string): Promise<void> {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      this.trackedDirs.delete(dir);
    } catch (error) {
      console.warn(`Failed to clean up directory ${dir}:`, error);
    }
  }

  async cleanupAll(): Promise<void> {
    const dirs = [...this.trackedDirs];
    await Promise.all(dirs.map((dir) => this.cleanup(dir)));
  }
}
