import { JsLibTypeAddress } from "../../dif/js-lib.ts";
import type { DIFValue } from "../../dif/types/mod.ts";
import {
    createDIFValueWithClassification,
    createDIFValueWithImplClassification,
    hasImplClassification
} from "../../dif/helpers/values.ts";

export const JS_UNDEFINED: DIFValue = createDIFValueWithImplClassification(
    null,
    [JsLibTypeAddress.undefined]
);

export function isJsUndefined(value: DIFValue): boolean {
    return hasImplClassification(value, JsLibTypeAddress.undefined);
}
