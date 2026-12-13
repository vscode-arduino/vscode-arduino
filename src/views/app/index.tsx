// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as React from "react";
import * as ReactDOM from "react-dom";
import { createRoot } from "react-dom/client";
import { Provider } from "react-redux";
import { Route, Router } from "react-router";
import { createBrowserHistory } from 'history';
import { applyMiddleware, createStore } from "redux";
import BoardConfig from "./components/BoardConfig";
import BoardManager from "./components/BoardManager";
import ExampleTreeView from "./components/ExampleTreeView";
import LibraryManager from "./components/LibraryManager";
import reducer from "./reducers";

import "./styles";

class App extends React.Component<{children: any}, {}> {
  public render() {
    return (<div>
        <div>
          { this.props.children }
        </div>
      </div>);
  }
}

const createStoreWithMiddleware = applyMiddleware()(createStore);
const store = createStoreWithMiddleware(reducer);
const history = createBrowserHistory();

const root = createRoot(document.getElementById("mainContent"))
root.render(
  <Provider store={store}>
    <Router history={ history }>
      <Route path="/" component={App}>
        <Route path="boardmanager" component={BoardManager} />
        <Route path="librarymanager" component={LibraryManager} />
        <Route path="boardconfig" component={BoardConfig} />
        <Route path="examples" component={ExampleTreeView} />
      </Route>
    </Router>
  </Provider>
);
