import { registerRootComponent } from "expo";

import App from "@/App";
import "@/lib/verify/engine"; // registers the background task before anything else runs

registerRootComponent(App);
