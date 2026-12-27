import type { Scalars } from '@prisma/orm-postgres/components/runtime';
import type { FieldOutputTypes, Models } from './contract/contract';

export type { Contract, FieldOutputTypes, Models } from './contract/contract';

export type Entitlement = Scalars<Models.public_Entitlement>;
export type JetstreamOrganization = Scalars<Models.public_JetstreamOrganization>;
export type OidcConfiguration = Scalars<Models.public_OidcConfiguration>;
export type SalesforceApi = Scalars<Models.public_SalesforceApi>;
export type SalesforceOrg = Scalars<Models.public_SalesforceOrg>;
export type SamlConfiguration = Scalars<Models.public_SamlConfiguration>;

export type SsoProvider = FieldOutputTypes['public']['LoginConfiguration']['ssoProvider'];
