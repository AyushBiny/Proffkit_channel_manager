export const DORM_GENDERS = ["MALE", "FEMALE", "MIXED"] as const;

export type DormGender = (typeof DORM_GENDERS)[number] | null;

export const CHANNEX_ROOM_KINDS = ["room", "dorm"] as const;

export type ChannexRoomKind = (typeof CHANNEX_ROOM_KINDS)[number];
