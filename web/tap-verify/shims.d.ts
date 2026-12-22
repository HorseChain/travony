declare module "react-dom/client" {
  export function createRoot(container: Element): { render(node: import("react").ReactNode): void };
}
declare module "react-dom" {
  export function flushSync<T>(fn: () => T): T;
}
declare module "*.css";
