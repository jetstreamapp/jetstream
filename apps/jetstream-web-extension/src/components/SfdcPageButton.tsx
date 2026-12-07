import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { useAtomValue } from 'jotai';
import { useState } from 'react';
import { chromeStorageOptions, chromeSyncStorage } from '../utils/extension.store';
import { getMyDomainHostForPage, sendMessage } from '../utils/web-extension.utils';
import JetstreamIcon from './icons/JetstreamIcon';

export function SfdcPageButton() {
  const { enabled } = useAtomValue(chromeStorageOptions);
  const { authTokens, buttonPosition } = useAtomValue(chromeSyncStorage);
  // Pages without a My Domain mapping (e.g. Visualforce) have no verifiable session, so the launcher could only show guidance there
  const [isSalesforcePage] = useState(
    () => !!document.querySelector('body.sfdcBody, body.ApexCSIPage, #auraLoadingBox') && !!getMyDomainHostForPage(location.hostname),
  );
  if (!isSalesforcePage || !enabled || !authTokens?.loggedIn || window.self !== window.top) {
    return null;
  }
  return (
    <button
      data-testid="jetstream-ext-page-button"
      css={css`
        z-index: 1000;
        display: block;
        position: fixed;
        vertical-align: middle;
        top: clamp(1px, ${buttonPosition.position}px, 100vh);
        ${buttonPosition.location}: -5px;
        opacity: ${buttonPosition.opacity};
        width: ${buttonPosition.inactiveSize}px;
        transition: transform 0.3s ease;

        transform-origin: top ${buttonPosition.location};

        background: none;
        border: none;
        padding: 0;
        margin: 0;
        cursor: pointer;
        outline: none;
        text-align: center;

        .jetstream-icon-tile {
          transition: fill 0.3s ease;
        }

        &:hover {
          opacity: 1;
          ${buttonPosition.location}: 0px;
          transform: scale(${buttonPosition.activeScale});

          .jetstream-icon-tile {
            fill: #0d9488;
          }
        }
      `}
      aria-label="Open Jetstream tools"
      onClick={(event) => {
        if (event.nativeEvent.isTrusted) {
          sendMessage({ message: 'OPEN_PAGE_TOOLS' }).catch((err) => logger.warn('Unable to open Jetstream page tools', err));
        }
      }}
    >
      <JetstreamIcon />
    </button>
  );
}
