INSERT INTO "ProtocolApp" ("id", "name", "tippingEnabled", "tipFeeBps", "createdAt")
VALUES ('extension', 'Browser Extension', true, 0, NOW())
ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name";
