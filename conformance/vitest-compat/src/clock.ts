export const later = (cb: (v: string) => void) => { setTimeout(() => cb('done'), 1000); };
export const tick = (cb: () => void) => { process.nextTick(cb); };
export const mode = () => import.meta.env.MODE;
export const envValue = (k: string) => (import.meta.env as Record<string, string>)[k];
