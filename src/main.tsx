import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App.js';
import { installApiAuthFetchInterceptor } from './core/apiFetch.js';
import './index.css';

installApiAuthFetchInterceptor();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
