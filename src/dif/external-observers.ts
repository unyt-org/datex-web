import { DIFHandler } from "./dif-handler.ts";
import {BaseSharedContainer} from "../shared-container/base-shared-container.ts";

/**
 * A {@link ExternalObserver} class can be registered in the {@link DIFHandler} to intercept property accesses and updates on DIF values.
 * This allows binding an external reactivity system (e.g. Vue.js, React, Svelte) to DATEX shared values.
 *
 * To register a {@link ExternalObserver} implementation, call {@link DIFHandler.registerExternalObserver} with the class as an argument.
 */
export abstract class ExternalObserver {
    constructor(value: BaseSharedContainer<unknown>) {
        this.bindNew(value);
    }
    abstract bindNew(value: BaseSharedContainer<unknown>): void;
    abstract onValueAccess(property?: unknown): void;
    abstract onValueUpdate(property?: unknown): void;
}
