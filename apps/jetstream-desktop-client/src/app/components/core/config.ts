import { AxiosAdapterConfig } from '@jetstream/shared/data';
import { desktopExtensionAxiosAdapter } from '../../utils/desktop-axios-adapter';

AxiosAdapterConfig.adapter = desktopExtensionAxiosAdapter;

export const CONFIG = {
  baseName: '/',
};
