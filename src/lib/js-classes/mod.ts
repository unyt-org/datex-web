import { type DIFHandler } from "../../dif/dif-handler.ts";
import { DATEX_CALLABLE_HASH, DATEX_PROPERTIES, DATEX_DOCS } from "../../dif/symbols.ts"
import type { DIFCoreValueCallable, DIFCoreValueEntityTypeDefinition, DIFTypeDefinition } from "../../dif/types/mod.ts";
import { Tagged } from "../special-core-types/tagged.ts";
import { unreachable } from "../../utils/exceptions.ts";

/**
 * Returns true if the type definition is a union that only consists of tagged types,
 * e.g entity (#A | #B(integer/u8) | ...)
 */
export function isTaggedUnionTypeDefinition(definition: DIFTypeDefinition): boolean {
    if (typeof definition !== "object" || definition === null || !("union" in definition)) {
        return false;
    }
    return definition.union.length > 0 && definition.union.every((type: unknown) => {
        if (Array.isArray(type) && typeof type[0] === "number") type = type[1];
        const variant = Array.isArray(type) ? type[1] : null;
        return typeof variant === "object" && variant !== null && "tagged_type" in variant;
    });
}

/**
 * Creates a JS class for an entity type definition.
 * Classes for tagged type unions extend the {@link Tagged} class.
 */
export function createClassForEntityType(
    entityDef: DIFCoreValueEntityTypeDefinition,
    dif: DIFHandler,
) {
    const [className, tyDefinition, impls] = entityDef;
    const items: string[] = [];
    const seen = new Set<string>();

    let index = 0;

    function generateMethod(
        name: string | null,
        isStatic: boolean,
        requiresAsync: boolean,
    ): string {
        const methodName = name ?? `__method_${index}`;
        const key = `${isStatic ? "static" : "instance"}::${methodName}`;
        if (seen.has(key)) {
            unreachable(`Duplicate method key: ${key}`);
        }
        seen.add(key);

        // TODO: should be set to async for owned external methods
        requiresAsync = true;

        const nativeName = JSON.stringify(name);
        const callStr = requiresAsync ? "await dif.callMethodAsync" : "dif.callMethodSync";
        const staticStr = isStatic ? "static " : "";
        const asyncStr = requiresAsync ? "async " : "";

        index++;
        return `
            ${staticStr}${asyncStr}${methodName}(...args) {
                return ${callStr}(
                    dif.convertJSValueToDIFValueContainer(this),
                    ${nativeName},
                    args
                );
            }
        `;
    }

    for (const impl of impls) {
        const [instanceMethods, staticMethods] = impl;
        // instance methods
        for (const method of instanceMethods) {
            const [, definition] = method;
            const [, name, requiresAsync] = definition;
            items.push(
                generateMethod(name, false, requiresAsync ?? false),
            );
        }
        // static methods
        for (const method of staticMethods) {
            const [, definition] = method;
            const [, name, requiresAsync] = definition;
            items.push(
                generateMethod(name, true, requiresAsync ?? false),
            );
        }
    }

    const properties = [];
    if ('map' in tyDefinition) {
        for (let [keyDef, _] of tyDefinition.map) {
            // FIXME: this is only a temporary shortcut solution
            if (keyDef[1]?.[1]?.literal) {
                properties.push(keyDef[1]?.[1]?.literal);
            }
        }
    }

    const propertyAccessors = properties.map((prop) => {
        return `
            get ${prop}() {
                const pointerAddress = dif.getPointerAddressForValue(this);
                if (pointerAddress) {
                   dif.markAccessForSharedValue(pointerAddress, ${JSON.stringify(prop)});
                }
                return this[DATEX_PROPERTIES].get(${JSON.stringify(prop)});
            }
            set ${prop}(value) {
                const key = ${JSON.stringify(prop)};
                const pointerAddress = dif.getPointerAddressForValue(this); // TODO: optimize pointer address retrieval
                if (pointerAddress) {
                    dif.triggerSet(pointerAddress, key, value);
                }
                this[DATEX_PROPERTIES].set(key, value);
                if (pointerAddress) {
                     // TODO: include in triggerSet lifecycle, but must be called after actual value is set
                    dif.triggerExternalObserversForSharedValue(this);
                }
            }
        `;
    });
    items.push(...propertyAccessors);

    const classBuilder = new Function(
        "dif",
        "__DatexTagged",
        "DATEX_PROPERTIES",
        `
   
        class ${className} ${isTaggedUnionTypeDefinition(tyDefinition) ? "extends __DatexTagged " : ""}{
            [DATEX_PROPERTIES] = new Map();
        
            ${items.join("\n")}
        }

        return ${className};
        `,
    ) as (dif: DIFHandler, tagged: typeof Tagged, DATEX_PROPERTIES: typeof DATEX_PROPERTIES) => new (...args: unknown[]) => unknown;
    const classDefinition = classBuilder(dif, Tagged, DATEX_PROPERTIES);

    // set correct DATEX_CALLABLE_HASH and DATEX_DOCS on all methods
    for (const impl of impls) {
        const [instanceMethods, staticMethods] = impl;
        // instance methods
        for (const [_, method] of instanceMethods) {
            setMethodMetadata(method, index, classDefinition, false);
        }
        // static methods
        for (const [_, method] of staticMethods) {
            setMethodMetadata(method, index, classDefinition, true);
        }
    }

    return classDefinition;
}

/**
 * Sets the DATEX_CALLABLE_HASH and DATEX_DOCS metadata on a method of a class definition.
 * @param callableDefinition
 * @param index
 * @param classDefinition
 * @param isStatic
 */
function setMethodMetadata(
    callableDefinition: DIFCoreValueCallable,
    index: number,
    classDefinition: new( ...args: unknown[]) => unknown,
    isStatic: boolean,
) {
    const [hash, name, _requiresAsync, docs] = callableDefinition;
    const methodName = name ?? `__method_${index}`;
    const methodRef = isStatic ? classDefinition[methodName] : classDefinition.prototype[methodName];

    if (methodRef) {
        Object.defineProperty(methodRef, DATEX_CALLABLE_HASH, {
            value: hash,
            writable: false,
        });
        Object.defineProperty(methodRef, DATEX_DOCS, {
            value: docs,
            writable: false,
        });
    }
}