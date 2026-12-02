import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/fraunces";
import { render } from "solid-js/web";
import App from "./app";
import "./styles.css";
import "./map.css";

render(() => <App />, document.getElementById("app")!);
