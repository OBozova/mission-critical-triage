import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'isPublic';

/** Marks a route as reachable without an API key (e.g. health checks). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
