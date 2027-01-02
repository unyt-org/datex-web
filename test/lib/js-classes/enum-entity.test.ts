import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import { DIFHandler } from "datex/dif/dif-handler.ts";
import { CoreLibTypeId } from "datex/dif/core.ts";
import type { DIFValueContainer } from "datex/dif/types/mod.ts";
import { EMPTY_TAG, Tagged, tagged } from "datex/lib/special-core-types/tagged.ts";
import { SharedContainerMutability } from "datex/shared-container/mod.ts";

const ENUM_ADDRESS = "000001";
const STRUCT_ADDRESS = "000002";

const META = { kind: "local", mutability: 0 };
const type = (def: unknown) => [CoreLibTypeId.Type, [META, def]];

const ENTITY_TYPES: Record<string, unknown> = {
    [ENUM_ADDRESS]: ["TestEnum", {
        union: [
            type({ tagged_type: ["Variant1", CoreLibTypeId.Unit] }),
            type({ tagged_type: ["Variant2", CoreLibTypeId.Unit] }),
            type({ tagged_type: ["Variant3", type(CoreLibTypeId.integer_u8)] }),
        ],
    }, []],
    [STRUCT_ADDRESS]: ["TestStruct", { map: [
        [type({literal: "a"}), type(CoreLibTypeId.integer_u8)],
    ] }, []],
};

function createHandler() {
    const handle = {
        has_address_with_ownership: () => true,
        resolve_pointer_address: (address: string) => [
            [CoreLibTypeId.EntityTypeDefinition, ENTITY_TYPES[address]],
            SharedContainerMutability.Immutable,
            CoreLibTypeId.Any,
        ],
    };
    // deno-lint-ignore no-explicit-any
    return new DIFHandler({ dif_interface: () => handle } as any);
}

const entity = (address: string, v: unknown) => ({ _: "c", c: [`'$${address}`], v }) as unknown as DIFValueContainer;
const tag = (t: unknown[], v: unknown) => ({ _: "t", t, v });

Deno.test("enum entity unit variant is a Tagged instance", () => {
    const dif = createHandler();
    const value = dif.resolveDIFValueContainer<Tagged<string>>(
        entity(ENUM_ADDRESS, tag(["Variant1", true], null)),
    );
    assertInstanceOf(value, Tagged);
    assertEquals(value.constructor.name, "TestEnum");
    assertEquals(value.tag, "Variant1");
    assertEquals(value.value, EMPTY_TAG);
});

Deno.test("enum entity variant with payload is a Tagged instance", () => {
    const dif = createHandler();
    const value = dif.resolveDIFValueContainer<Tagged<string, number>>(
        entity(ENUM_ADDRESS, tag(["Variant3"], [CoreLibTypeId.integer_u8, 3])),
    );
    assertInstanceOf(value, Tagged);
    assertEquals(value.tag, "Variant3");
    assertEquals(value.value, 3);
});

Deno.test("enum entity keeps its entity type when converted back to DIF", () => {
    const dif = createHandler();
    const value = dif.resolveDIFValueContainer(entity(ENUM_ADDRESS, tag(["Variant1", true], null)));
    assertEquals(
        dif.convertJSValueToDIFValueContainer(value) as unknown,
        {
            _: "c",
            c: [`'$${ENUM_ADDRESS}`, []],
            v: tag(["Variant1", true], [CoreLibTypeId.Unit, null]),
        },
    );
    // plain tagged values have no entity type
    assertEquals(
        dif.convertJSValueToDIFValueContainer(tagged("Variant1")) as unknown,
        tag(["Variant1", true], [CoreLibTypeId.Unit, null]),
    );
});

Deno.test("struct entities dont extend Tagged", () => {
    const dif = createHandler();
    const value = dif.resolveDIFValueContainer<{ a: number }>(
        entity(STRUCT_ADDRESS, [CoreLibTypeId.Map, { a: 1 }]),
    );
    assert(!(value instanceof Tagged));
    assertEquals(value.constructor.name, "TestStruct");
    assertEquals(value.a, 1);
});

Deno.test("tagged values with direct payloads", () => {
    const dif = createHandler();
    for (const payload of ["hello", 1.5, true, null]) {
        assertEquals(
            dif.resolveDIFValueContainer(tag(["A"], payload) as unknown as DIFValueContainer),
            tagged("A", payload),
        );
    }
});
