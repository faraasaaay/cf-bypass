// Minimal typings for the `xvfb` package (it ships no .d.ts).
declare module 'xvfb' {
    class Xvfb {
        constructor(options?: {
            silent?: boolean;
            displayNum?: number;
            reuse?: boolean;
            timeout?: number;
            xvfb_args?: string[];
        });
        start(cb?: (err?: Error) => void): void;
        startSync(): void;
        stop(cb?: () => void): void;
        stopSync(): void;
    }
    export default Xvfb;
}
