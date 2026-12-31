/** A module worker for `BrowserCompiler`. Load it through the page's bundler. */

import init, { Compiler } from '@hew-lang/browser-compiler';
import { serveCompiler } from './hew-compiler-service.js';

serveCompiler({ init, Compiler });
