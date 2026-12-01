/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { GoogleGenAI } from './js-genai.js';
import { initGeminiLive, updateLiveTools } from './gemini-live.js';
import { getAllFrameOrigins } from './utils.js';

const statusDiv = document.getElementById('status');
const tbody = document.getElementById('tableBody');
const thead = document.getElementById('tableHeaderRow');
const copyToClipboard = document.getElementById('copyToClipboard');
const copyAsScriptToolConfig = document.getElementById('copyAsScriptToolConfig');
const copyAsJSON = document.getElementById('copyAsJSON');
const toolNames = document.getElementById('toolNames');
const inputArgsText = document.getElementById('inputArgsText');
const executeBtn = document.getElementById('executeBtn');
const toolResults = document.getElementById('toolResults');
const userPromptText = document.getElementById('userPromptText');
const promptBtn = document.getElementById('promptBtn');
const traceBtn = document.getElementById('traceBtn');
const resetBtn = document.getElementById('resetBtn');
const apiKeyBtn = document.getElementById('apiKeyBtn');
const promptResults = document.getElementById('promptResults');
const advancedSection = document.getElementById('advancedSection');
const micBtn = document.getElementById('micBtn');
const suggestUserPromptCheckbox = document.getElementById('suggestUserPromptCheckbox');
const toolRetrievalCheckbox = document.getElementById('toolRetrievalCheckbox');

// First, request list of tools from content script living in top-level frame.
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const fromOrigins = await getAllFrameOrigins(tab.id);
    await chrome.tabs.sendMessage(tab.id, { action: 'LIST_TOOLS', fromOrigins }, { frameId: 0 });
  } catch (error) {
    const statusDiv = document.getElementById('status');
    statusDiv.textContent = error;
    statusDiv.hidden = false;
    copyToClipboard.hidden = true;
  }
})();

let currentTools = [];

let userPromptPendingId = 0;
let lastSuggestedUserPrompt = '';

// Listen for the results coming back from content.js
chrome.runtime.onMessage.addListener(async ({ message, tools, url, type, tabId }, sender) => {
  // Internal signals (e.g. contentScriptReady) are handled elsewhere.
  if (type) return;
  if (sender.frameId && sender.frameId !== 0) return;
  if (!message && !tools) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (sender.tab && sender.tab.id !== tab.id) return;
  // Ignore errors about other tabs, e.g. the mic permission popup window.
  if (tabId && tabId !== tab.id) return;

  tbody.innerHTML = '';
  thead.innerHTML = '';
  toolNames.innerHTML = '';

  statusDiv.textContent = message;
  statusDiv.hidden = !message;

  const haveNewTools = JSON.stringify(currentTools) !== JSON.stringify(tools);

  currentTools = tools;
  if (haveNewTools) updateLiveTools();

  if (!tools || tools.length === 0) {
    const row = document.createElement('tr');
    row.innerHTML = `<td colspan="100%"><i>No tools registered yet in ${url || tab.url}</i></td>`;
    tbody.appendChild(row);
    inputArgsText.value = '';
    inputArgsText.disabled = true;
    toolNames.disabled = true;
    executeBtn.disabled = true;
    copyToClipboard.hidden = true;
    return;
  }

  inputArgsText.disabled = false;
  toolNames.disabled = false;
  executeBtn.disabled = false;
  copyToClipboard.hidden = false;

  const KEYS = ['description', 'inputSchema', 'outputSchema', 'annotations', 'name'];
  const keys = KEYS.filter((key) => tools.some((tool) => key in tool && tool[key]));
  keys.forEach((key) => {
    const th = document.createElement('th');
    th.textContent = key;
    thead.appendChild(th);
  });

  tools.forEach((item) => {
    const row = document.createElement('tr');
    keys.forEach((key) => {
      const td = document.createElement('td');
      row.appendChild(td);
      // Leave the cell empty for tools that don't have this field.
      if (item[key] == null) return;
      const pre = document.createElement('pre');
      try {
        const value = typeof item[key] === 'object' ? item[key] : JSON.parse(item[key]);
        pre.textContent = JSON.stringify(value, '', '  ');
        td.appendChild(pre);
      } catch (error) {
        td.textContent = item[key];
      }
    });
    tbody.appendChild(row);

    const option = document.createElement('option');
    option.textContent = `"${item.name}"${item.frameId !== 0 ? ` (${item.frameId})` : ''}`;
    toolNames.appendChild(option);
  });
  updateDefaultValueForInputArgs();

  if (haveNewTools) suggestUserPrompt();
});

tbody.ondblclick = () => {
  tbody.classList.toggle('prettify');
};

copyAsScriptToolConfig.onclick = async () => {
  const text = currentTools
    .map((tool) => {
      return `\
script_tools {
  name: ${JSON.stringify(tool.name)}
  description: ${JSON.stringify(tool.description || '')}
  input_schema: ${JSON.stringify(JSON.stringify(tool.inputSchema || { type: 'object', properties: {} }))}
}`;
    })
    .join('\r\n');
  await navigator.clipboard.writeText(text);
};

copyAsJSON.onclick = async () => {
  const tools = currentTools.map(({ name, description, inputSchema, outputSchema }) => ({
    name,
    description,
    inputSchema,
    outputSchema,
  }));
  await navigator.clipboard.writeText(JSON.stringify(tools, '', '  '));
};

// Interact with the page

let genAI, chat;
// Tool retrieval runs on the Interactions API, which keeps the conversation
// history server-side and chains turns by interaction id.
let previousInteractionId;

async function initGenAI() {
  let env;
  try {
    // Try load .env.json if present.
    env = (await import('./.env.json', { with: { type: 'json' } })).default;
  } catch {}
  if (env?.apiKey) localStorage.apiKey ??= env.apiKey;
  if (['gemini-2.5-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash'].includes(localStorage.model)) {
    localStorage.model = 'gemini-3.6-flash';
  }
  if (['gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite'].includes(localStorage.model)) {
    localStorage.model = 'gemini-3.5-flash-lite';
  }
  localStorage.model ??= env?.model || 'gemini-3.6-flash';
  genAI = localStorage.apiKey
    ? new GoogleGenAI({ apiKey: localStorage.apiKey, apiVersion: 'v1beta' })
    : undefined;
  promptBtn.disabled = !localStorage.apiKey;
  resetBtn.disabled = !localStorage.apiKey;
  apiKeyBtn.textContent = localStorage.apiKey ? 'Update Gemini API key' : 'Set Gemini API key';

  suggestUserPromptCheckbox.checked = localStorage.suggestUserPrompt !== 'false';
  updateToolRetrievalCheckbox();
}

// Tool retrieval is supported on Gemini 3.6 and later models only.
function supportsToolRetrieval(model) {
  const version = model?.match(/^gemini-(\d+(?:\.\d+)?)/)?.[1];
  return parseFloat(version) >= 3.6;
}

function isToolRetrievalEnabled() {
  return localStorage.toolRetrieval === 'true' && supportsToolRetrieval(localStorage.model);
}

function updateToolRetrievalCheckbox() {
  toolRetrievalCheckbox.disabled = !supportsToolRetrieval(localStorage.model);
  toolRetrievalCheckbox.checked = isToolRetrievalEnabled();
}

await initGenAI();

document.querySelectorAll('input[name="model"]').forEach((radio) => {
  radio.checked = radio.value === localStorage.model;
  radio.onclick = () => {
    localStorage.model = radio.value;
    chat = undefined;
    previousInteractionId = undefined;
    updateToolRetrievalCheckbox();
    advancedSection.hidePopover();
  };
});

suggestUserPromptCheckbox.onchange = () => {
  localStorage.suggestUserPrompt = suggestUserPromptCheckbox.checked;
  if (localStorage.suggestUserPrompt) suggestUserPrompt();
  advancedSection.hidePopover();
};

toolRetrievalCheckbox.onchange = () => {
  localStorage.toolRetrieval = toolRetrievalCheckbox.checked;
  // Switching APIs starts a new conversation.
  chat = undefined;
  previousInteractionId = undefined;
  advancedSection.hidePopover();
};

async function suggestUserPrompt() {
  if (localStorage.suggestUserPrompt === 'false') return;
  if (currentTools.length == 0 || !genAI || userPromptText.value !== lastSuggestedUserPrompt)
    return;
  const userPromptId = ++userPromptPendingId;
  const response = await genAI.models.generateContent({
    model: localStorage.model,
    contents: [
      '**Context:**',
      `Today's date is: ${getFormattedDate()}`,
      '**Tool Rules:**',
      '1. **Bank Transaction Filter:** Use **PAST** dates only (e.g., "last month," "December 15th," "yesterday").',
      '2. **Flight Search:** Use **FUTURE** dates only (e.g., "next week," "February 15th").',
      '3. **Accommodation Search:** Use **FUTURE** dates only (e.g., "next weekend," "March 15th").',
      '**Task:**',
      'Generate one natural user query for a range of tools below, ideally chaining them together.',
      'Ensure the date makes sense relative to today.',
      'Output the query text only.',
      '**Tools:**',
      JSON.stringify(currentTools),
    ],
  });
  if (userPromptId !== userPromptPendingId || userPromptText.value !== lastSuggestedUserPrompt)
    return;
  lastSuggestedUserPrompt = response.text;
  userPromptText.value = '';
  for (const chunk of response.text) {
    await new Promise((r) => requestAnimationFrame(r));
    userPromptText.value += chunk;
  }
}

userPromptText.onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    promptBtn.click();
  }
};

promptBtn.onclick = async () => {
  try {
    await promptAI();
  } catch (error) {
    trace.push({ error });
    logPrompt(`⚠️ Error: "${error}"`);
  }
};

let trace = [];

async function promptAI() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const message = userPromptText.value;
  userPromptText.value = '';
  lastSuggestedUserPrompt = '';
  promptResults.textContent += `User prompt: "${message}"\n`;

  if (isToolRetrievalEnabled()) {
    await promptAIWithToolRetrieval(tab, message);
    return;
  }

  chat ??= genAI.chats.create({ model: localStorage.model });

  const sendMessageParams = { message, config: getConfig() };
  trace.push({ userPrompt: sendMessageParams });
  let currentResult = await chat.sendMessage(sendMessageParams);
  let finalResponseGiven = false;

  while (!finalResponseGiven) {
    const response = currentResult;
    trace.push({ response });
    const functionCalls = response.functionCalls || [];

    if (functionCalls.length === 0) {
      if (!response.text) {
        logPrompt(`⚠️ AI response has no text: ${JSON.stringify(response.candidates)}\n`);
      } else {
        logPrompt(`AI result: ${response.text?.trim()}\n`);
      }
      finalResponseGiven = true;
    } else {
      const toolResponses = [];
      for (const { name: toolName, args: inputArgs } of functionCalls) {
        const { frameId, name } = parseToolName(toolName);
        logPrompt(`AI calling tool "${name}" with ${JSON.stringify(inputArgs)}`);
        try {
          const result = await executeTool(tab.id, name, inputArgs, frameId);
          toolResponses.push({ functionResponse: { name: toolName, response: { result } } });
          logPrompt(`Tool "${name}" result: ${result}`);
        } catch (e) {
          logPrompt(`⚠️ Error executing tool "${name}": ${e.message}`);
          toolResponses.push({
            functionResponse: { name: toolName, response: { error: e.message } },
          });
        }
      }

      const sendMessageParams = { message: toolResponses, config: getConfig() };
      trace.push({ userPrompt: sendMessageParams });
      currentResult = await chat.sendMessage(sendMessageParams);
    }
  }
}

// Tool retrieval: every WebMCP tool is declared with `defer_loading`, so only
// its name and description are sent upfront. Gemini searches for the tools it
// needs and loads their schemas on demand, all within the same request.
// See https://ai.google.dev/gemini-api/docs/tool-retrieval
async function promptAIWithToolRetrieval(tab, message) {
  let input = message;

  while (true) {
    const params = {
      model: localStorage.model,
      input,
      system_instruction: getSystemInstruction().join('\n'),
      // Tools aren't preserved across chained interactions, and `tool_search`
      // must be present on every request that defers tools.
      tools: getInteractionTools(),
      previous_interaction_id: previousInteractionId,
    };
    trace.push({ interactionRequest: params });
    const interaction = await genAI.interactions.create(params);
    trace.push({ interaction });
    previousInteractionId = interaction.id;

    const functionResults = [];
    // Check steps for function calls rather than relying on `status` alone, as
    // it isn't always `requires_action` when a function call is returned.
    for (const step of interaction.steps ?? []) {
      if (step.type === 'tool_search_call') {
        const names = step.arguments?.function_names;
        const query = Array.isArray(names)
          ? names.map((n) => `"${parseToolName(n).name}"`).join(', ')
          : JSON.stringify(step.arguments);
        logPrompt(`AI searching tools: ${query}`);
      } else if (step.type === 'tool_search_result') {
        const names = (Array.isArray(step.result) ? step.result : [])
          .filter((tool) => tool?.name)
          .map((tool) => `"${parseToolName(tool.name).name}"`);
        logPrompt(`Tools loaded: ${names.length ? names.join(', ') : 'none'}`);
      } else if (step.type === 'function_call') {
        const { frameId, name } = parseToolName(step.name);
        const inputArgs = step.arguments ?? {};
        logPrompt(`AI calling tool "${name}" with ${JSON.stringify(inputArgs)}`);
        let text;
        try {
          const result = await executeTool(tab.id, name, inputArgs, frameId);
          text = typeof result === 'string' ? result : JSON.stringify(result);
          logPrompt(`Tool "${name}" result: ${text}`);
        } catch (e) {
          logPrompt(`⚠️ Error executing tool "${name}": ${e.message}`);
          text = JSON.stringify({ error: e.message });
        }
        functionResults.push({
          type: 'function_result',
          name: step.name,
          call_id: step.id,
          result: [{ type: 'text', text: text ?? '' }],
        });
      }
    }

    if (functionResults.length === 0) {
      const text = getInteractionText(interaction);
      if (!text) {
        logPrompt(`⚠️ AI response has no text: ${JSON.stringify(interaction.steps)}\n`);
      } else {
        logPrompt(`AI result: ${text.trim()}\n`);
      }
      return;
    }
    input = functionResults;
  }
}

function getInteractionTools() {
  return [
    { type: 'tool_search' },
    ...currentTools.map(({ frameId, name, description, inputSchema }) => ({
      type: 'function',
      name: `_${frameId}_${name}`,
      description,
      // Unloaded schemas aren't billed, but the model can't call a deferred
      // tool without parameters, so always send a full schema.
      parameters: inputSchema || { type: 'object', properties: {} },
      defer_loading: true,
    })),
  ];
}

function getInteractionText(interaction) {
  if (interaction.output_text) return interaction.output_text;
  return (interaction.steps ?? [])
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .filter((content) => content.type === 'text')
    .map((content) => content.text)
    .join('');
}

// Tool names are prefixed with their frame id, e.g. `_0_searchFlights`.
function parseToolName(toolName) {
  const [frameId, name] = toolName.split(/_(.*)/s)[1].split(/_(.*)/s);
  return { frameId: parseInt(frameId), name };
}

resetBtn.onclick = () => {
  chat = undefined;
  previousInteractionId = undefined;
  trace = [];
  userPromptText.value = '';
  lastSuggestedUserPrompt = '';
  promptResults.textContent = '';
  suggestUserPrompt();
};

apiKeyBtn.onclick = async () => {
  const apiKey = prompt('Enter Gemini API key', localStorage.apiKey);
  if (apiKey == null) return;
  localStorage.apiKey = apiKey;
  await initGenAI();
  suggestUserPrompt();
};

traceBtn.onclick = async () => {
  const text = JSON.stringify(trace, '', ' ');
  await navigator.clipboard.writeText(text);
};

executeBtn.onclick = async () => {
  toolResults.textContent = '';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const { name, frameId } = currentTools[toolNames.selectedIndex];
  try {
    const inputArgs = JSON.parse(inputArgsText.value);
    toolResults.textContent = await executeTool(tab.id, name, inputArgs, frameId);
  } catch (error) {
    toolResults.textContent = `⚠️ Error: "${error}"`;
  }
};

async function executeTool(tabId, name, inputArgs, frameId) {
  let toolsReady;
  const toolsPromise = new Promise((resolve) => {
    toolsReady = resolve;
  });

  let targetTabId = tabId;
  let contentScriptReadyResolve;
  const contentScriptReadyPromise = new Promise((r) => { contentScriptReadyResolve = r; });

  const listener = (msg, sender) => {
    if (msg.type === 'contentScriptReady' && sender.tab) {
      if (sender.tab.id === tabId || sender.tab.openerTabId === tabId) {
        targetTabId = sender.tab.id;
        contentScriptReadyResolve();
      }
    }
    if (msg.tools && sender.tab?.id === targetTabId) {
      toolsReady();
    }
  };
  chrome.runtime.onMessage.addListener(listener);

  try {
    try {
      const result = await chrome.tabs.sendMessage(
        tabId,
        { action: 'EXECUTE_TOOL', name, inputArgs },
        { frameId },
      );
      if (result !== null) return result;
    } catch (error) {
      if (!/message channel (is )?closed/.test(error.message)) throw error;
    }

    // A navigation was triggered. The result will be on the next document,
    // which may live in a new tab if the tool opened one.
    await Promise.race([
      contentScriptReadyPromise,
      new Promise((r) => setTimeout(r, 2000)),
    ]);

    await Promise.race([
      toolsPromise,
      new Promise((r) => setTimeout(r, 2000)),
    ]);

    await waitForPageLoad(targetTabId);

    return await chrome.tabs.sendMessage(
      targetTabId,
      { action: 'GET_CROSS_DOCUMENT_SCRIPT_TOOL_RESULT' },
      // The original frameId only makes sense in the original tab.
      { frameId: targetTabId === tabId ? frameId : 0 },
    );
  } finally {
    chrome.runtime.onMessage.removeListener(listener);
  }
}

toolNames.onchange = updateDefaultValueForInputArgs;

function updateDefaultValueForInputArgs() {
  const { inputSchema } = currentTools[toolNames.selectedIndex] ?? {};
  const template = inputSchema ? generateTemplateFromSchema(inputSchema) : {};
  inputArgsText.value = JSON.stringify(template, '', ' ');
}

// Initialize Gemini Live
initGeminiLive({
  micBtn,
  apiKeyBtn,
  getTools: () => currentTools,
  getConfig,
  executeTool,
  logPrompt,
  addToTrace: (o) => trace.push(o),
});

// Utils

function logPrompt(text) {
  promptResults.textContent += `${text}\n`;
  promptResults.scrollTop = promptResults.scrollHeight;
}

function getFormattedDate() {
  const today = new Date();
  return today.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function getSystemInstruction() {
  return [
    'You are an assistant embedded in a browser tab.',
    'User prompts typically refer to the current tab unless stated otherwise.',
    'Use the provided tools to query page content when you need it.',
    `Today's date is: ${getFormattedDate()}`,
    'CRITICAL RULE: Whenever the user provides a relative date (e.g., "next Monday", "tomorrow", "in 3 days"),  you must calculate the exact calendar date based on today\'s date.',
    'CRITICAL RULE: Do not try to use other tools than the available ones.',
  ];
}

function getConfig() {
  const systemInstruction = getSystemInstruction();

  const functionDeclarations = currentTools.map(
    ({
      frameId,
      name,
      description,
      inputSchema: parametersJsonSchema,
      outputSchema: responseJsonSchema,
    }) => ({
      name: `_${frameId}_${name}`,
      description,
      parametersJsonSchema,
      responseJsonSchema,
    }),
  );
  return { systemInstruction, tools: [{ functionDeclarations }] };
}

function generateTemplateFromSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    return null;
  }

  if (schema.hasOwnProperty('const')) {
    return schema.const;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateTemplateFromSchema(schema.oneOf[0]);
  }

  if (schema.hasOwnProperty('default')) {
    return schema.default;
  }

  if (Array.isArray(schema.examples) && schema.examples.length > 0) {
    return schema.examples[0];
  }

  switch (schema.type) {
    case 'object':
      const obj = {};
      if (schema.properties) {
        Object.keys(schema.properties).forEach((key) => {
          obj[key] = generateTemplateFromSchema(schema.properties[key]);
        });
      }
      return obj;

    case 'array':
      if (schema.items) {
        return [generateTemplateFromSchema(schema.items)];
      }
      return [];

    case 'string':
      if (schema.enum && schema.enum.length > 0) {
        return schema.enum[0];
      }
      if (schema.format === 'date') {
        return new Date().toISOString().substring(0, 10);
      }
      // yyyy-MM-ddThh:mm:ss.SSS
      if (
        schema.format ===
        '^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,3})?)?$'
      ) {
        return new Date().toISOString().substring(0, 23);
      }
      // yyyy-MM-ddThh:mm:ss
      if (
        schema.format ===
        '^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'
      ) {
        return new Date().toISOString().substring(0, 19);
      }
      // yyyy-MM-ddThh:mm
      if (schema.format === '^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]$') {
        return new Date().toISOString().substring(0, 16);
      }
      // yyyy-MM
      if (schema.format === '^[0-9]{4}-(0[1-9]|1[0-2])$') {
        return new Date().toISOString().substring(0, 7);
      }
      // yyyy-Www
      if (schema.format === '^[0-9]{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$') {
        return `${new Date().toISOString().substring(0, 4)}-W01`;
      }
      // HH:mm:ss.SSS
      if (schema.format === '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,3})?)?$') {
        return new Date().toISOString().substring(11, 23);
      }
      // HH:mm:ss
      if (schema.format === '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$') {
        return new Date().toISOString().substring(11, 19);
      }
      // HH:mm
      if (schema.format === '^([01][0-9]|2[0-3]):[0-5][0-9]$') {
        return new Date().toISOString().substring(11, 16);
      }
      if (schema.format === '^#[0-9a-zA-Z]{6}$') {
        return '#ff00ff';
      }
      if (schema.format === 'tel') {
        return '123-456-7890';
      }
      if (schema.format === 'email') {
        return 'user@example.com';
      }
      return 'example_string';

    case 'number':
    case 'integer':
      if (schema.minimum !== undefined) return schema.minimum;
      return 0;

    case 'boolean':
      return false;

    case 'null':
      return null;

    default:
      return {};
  }
}

function waitForPageLoad(tabId) {
  return new Promise((resolve) => {
    let timeoutId;
    const done = () => {
      clearTimeout(timeoutId);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') done();
    };

    timeoutId = setTimeout(done, 5000); // resolve rather than reject to avoid crashing the AI loop
    chrome.tabs.onUpdated.addListener(listener);

    // The tab may already be done loading, or gone; don't wait on the
    // timeout for those.
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') done();
    }).catch(done);
  });
}

document.querySelectorAll('.collapsible-header').forEach((header) => {
  header.addEventListener('click', () => {
    header.classList.toggle('collapsed');
    const content = header.nextElementSibling;
    if (content?.classList.contains('section-content')) {
      content.classList.toggle('is-hidden');
    }
  });
});
