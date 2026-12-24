declare const chrome: any;
declare var DUB: any;
declare function importScripts(...urls: string[]): void;

// Compatibility properties used by the extension across supported player DOMs.
interface Element {
  click(): void;
  dataset: DOMStringMap;
  pause?(): void;
}
interface HTMLElement {
  value: string;
  checked: boolean;
  disabled: boolean;
  src: string;
  play(): Promise<void>;
}
interface EventTarget {
  value?: string;
  checked?: boolean;
}
interface Document {
  webkitFullscreenElement?: Element | null;
}
interface HTMLAudioElement {
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
}
