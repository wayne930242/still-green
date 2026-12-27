import { basename } from "node:path";

export const findProject = (cwd: string) => ({ root: cwd, name: basename(cwd), config: null });

export const milliseconds = (_text: string): number | null => null;
