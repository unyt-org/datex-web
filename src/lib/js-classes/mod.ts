import { type DIFHandler, DATEX_CALLABLE_HASH, DATEX_DOCS } from "../../dif/dif-handler.ts";
import type {DIFCoreValueCallable, DIFCoreValueEntityTypeDefinition} from "../../dif/types/mod.ts";
import { unreachable } from "../../utils/exceptions.ts";

export function createClassForEntityType(
    entityDef: DIFCoreValueEntityTypeDefinition,
    dif: DIFHandler,
) {
    const [className, _tyDefinition, impls] = entityDef;
    const methods: string[] = [];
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
            methods.push(
                generateMethod(name, false, requiresAsync ?? false),
            );
        }
        // static methods
        for (const method of staticMethods) {
            const [, definition] = method;
            const [, name, requiresAsync] = definition;
            methods.push(
                generateMethod(name, true, requiresAsync ?? false),
            );
        }
    }

    const classBuilder = new Function(
        "dif",
        `
        class ${className} {
            ${methods.join("\n")}
        }

        return ${className};
        `,
    ) as (dif: DIFHandler) => new (...args: unknown[]) => unknown;
    const classDefinition = classBuilder(dif);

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