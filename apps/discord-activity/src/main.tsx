import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { Toaster } from 'sonner';

import '@fontsource/bricolage-grotesque/700.css';
import '@fontsource/bricolage-grotesque/800.css';
import '@fontsource/source-sans-3/400.css';
import '@fontsource/source-sans-3/500.css';
import '@fontsource/source-sans-3/600.css';
import '@fontsource/source-sans-3/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import 'sonner/dist/styles.css';

import { ActivityApp } from './ActivityApp';
import { App } from './App';
import { insideDiscord } from './discord';
import { HubApp } from './HubApp';
import { WatchApp } from './WatchApp';
import { isWatchPath } from './watch';
import './styles.css';

const root = document.getElementById('root');
if (root) {
  const isStage0 = new URLSearchParams(location.search).has('stage0');
  createRoot(root).render(
    <StrictMode>
      <MotionConfig reducedMotion="user">
        {insideDiscord() && !isStage0 ? (
          <ActivityApp />
        ) : isWatchPath(location.pathname, location.hash) ? (
          <WatchApp />
        ) : isStage0 ? (
          <App />
        ) : (
          <HubApp />
        )}
        <Toaster
          theme="dark"
          position="bottom-right"
          toastOptions={{
            className: 'rd-toast',
          }}
        />
      </MotionConfig>
    </StrictMode>,
  );
}
