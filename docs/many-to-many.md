# Many-to-many relations

A document can have several tags. To let callers search by tag and see the matching documents, declare `tags` on the document entity. The target is a compiled Talvy entity. It supplies the schema, `authorizeRead`, row scope and filter permissions. You can leave it out of the runtime's top-level entity list.

## Drizzle

Use the same database handle for both entities. The keys name columns on the join table that point to the parent and target primary keys. Give each pair a unique constraint.

```ts
const tags = drizzleEntity({
  db, table: tagTable, name: "tags",
  expose: ["id", "name"],
  privateColumns: ["internalNote"],
  filters: { name: ["eq"] },
  scope: (ctx, tag) => eq(tag.tenantId, ctx.tenantId),
});

const documents = drizzleEntity({
  db, table: documentTable, name: "documents",
  expose: ["id", "title"],
  scope: (ctx, doc) => eq(doc.tenantId, ctx.tenantId),
  relations: {
    tags: {
      kind: "manyToMany", target: tags, through: documentTags,
      sourceKey: "documentId", targetKey: "tagId",
      scope: (ctx, link) => eq(link.tenantId, ctx.tenantId),
      expose: ["name"], maxItemsPerParent: 5,
    },
  },
});
```

The relation's `scope` filters join rows. Omit it only when the links need no separate access check. The relation can narrow the target's `expose` list. Talvy rejects a column listed in both `privateColumns` and `expose`.

## Prisma

Create the target with `createPrismaEntity` on the same client. For a Prisma list named `tags`, use `relations: { tags: { kind: "manyToMany", target: tags } }`. For an explicit join model, name the list on the parent and the to-one field on each link.

```ts
relations: {
  tags: {
    kind: "manyToMany", target: tags,
    through: {
      relation: "documentTags", target: "tag",
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
    },
  },
},
```

## Custom sources

In `createSourceEntity`, return links as `{ sourceId, targetId }` pairs. Talvy loads linked IDs through the target's scoped source. Each source must apply the scope it receives. Return a complete array from the parent source when filtering by tags. A pre-paged response cannot establish the matching count.

```ts
relations: {
  tags: {
    kind: "manyToMany", target: tags,
    through: async ({ ids }) => links.filter((link) => ids.includes(link.sourceId)),
    scope: (ctx, link) => link["tenantId"] === ctx.tenantId,
  },
},
```

## Query documents

```ts
await runtime.query(ctx, "documents", {
  where: { tags: { name: "urgent" } },
  include: ["tags"],
  limitPerParent: 3,
});
```

`where: { "tags.name": "urgent" }` works too. If the parent declares `filters`, allow `"tags.name": ["eq"]` there as well. One visible tag must satisfy all predicates on that relation. The filter selects documents. The include returns their visible tags, even those with other names.

Collections load only on request, up to 10 items per parent by default and 100 at most. Use `fields: ["title", "tags.name"]` to project a subset. You can filter before grouping documents. Leave out `include` and use parent columns as group keys.
