import { Bonjour } from "bonjour-service";
import { APP_PATH } from "./appLink.js";
import { PROTOCOL_VERSION } from "./protocol.js";

/** The Bonjour service IPPYTV on the Apple TV looks for: `_ippytv-bridge._tcp`. */
export const SERVICE_TYPE = "ippytv-bridge";

export interface AnnouncedService {
  name: string;
  type: string;
  port: number;
  txt: Record<string, string>;
}

/** What actually sends mDNS packets. Replaced in tests. */
export interface MdnsPublisher {
  publish(service: AnnouncedService): void;
  stop(): Promise<void>;
}

export class BonjourPublisher implements MdnsPublisher {
  private bonjour: Bonjour | null = null;

  constructor(private readonly onError: (message: string) => void = () => {}) {}

  publish(service: AnnouncedService): void {
    const bonjour = new Bonjour({}, (error: unknown) => {
      this.onError(`mDNS error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.bonjour = bonjour;
    const published = bonjour.publish({ ...service, protocol: "tcp" });
    published.on("error", (error: unknown) => {
      this.onError(`mDNS announcement failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  stop(): Promise<void> {
    const bonjour = this.bonjour;
    this.bonjour = null;
    if (!bonjour) return Promise.resolve();
    return new Promise((resolve) => {
      bonjour.unpublishAll(() => {
        bonjour.destroy();
        resolve();
      });
    });
  }
}

export interface AnnouncementOptions {
  name: string;
  port: number;
  publisher?: MdnsPublisher;
  log?: (message: string) => void;
}

/**
 * Announces the app endpoint on the local network so the Apple TV can show
 * "Forbind til <name>" ("Connect to <name>") without anyone typing an IP address.
 * The announcement reveals only name, port and path; pairing still requires the owner's approval.
 */
export function announceBridge(options: AnnouncementOptions): MdnsPublisher {
  const log = options.log ?? (() => {});
  const publisher = options.publisher ?? new BonjourPublisher(log);
  const service: AnnouncedService = {
    name: options.name,
    type: SERVICE_TYPE,
    port: options.port,
    txt: { path: APP_PATH, protocol: String(PROTOCOL_VERSION) },
  };
  try {
    publisher.publish(service);
    log(`Announcing the bridge on the network as "${service.name}" (_${SERVICE_TYPE}._tcp).`);
  } catch (error) {
    log(`Could not announce the bridge with mDNS: ${error instanceof Error ? error.message : String(error)}`);
  }
  return publisher;
}
