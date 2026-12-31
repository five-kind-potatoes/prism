package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// geminiChat은 Google Gemini REST API(generateContent / streamGenerateContent)처럼 답한다.
func geminiChat(w http.ResponseWriter, r *http.Request) {
	spec := r.PathValue("spec")
	modelName, action, ok := strings.Cut(spec, ":")
	if !ok || modelName == "" || (action != "generateContent" && action != "streamGenerateContent") {
		geminiError(w, http.StatusNotFound, "알 수 없는 Gemini 경로입니다: "+spec)
		return
	}
	stream := action == "streamGenerateContent"

	var req struct {
		SystemInstruction any `json:"systemInstruction"`
		Contents          []struct {
			Role  string `json:"role"`
			Parts []struct {
				Text             string `json:"text"`
				FunctionCall     any    `json:"functionCall"`
				FunctionResponse *struct {
					Name     string `json:"name"`
					Response object `json:"response"`
				} `json:"functionResponse"`
			} `json:"parts"`
		} `json:"contents"`
		GenerationConfig any `json:"generationConfig"`
		Tools []struct {
			FunctionDeclarations []struct {
				Name                 string          `json:"name"`
				Description          string          `json:"description"`
				Parameters           json.RawMessage `json:"parameters"`
				ParametersJsonSchema json.RawMessage `json:"parametersJsonSchema"`
			} `json:"functionDeclarations"`
		} `json:"tools"`
		ToolConfig any `json:"toolConfig"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		geminiError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(req.Contents) == 0 {
		geminiError(w, http.StatusBadRequest, "contents가 필요합니다")
		return
	}

	last := req.Contents[len(req.Contents)-1]
	var qParts, results []string
	for _, p := range last.Parts {
		if p.Text != "" {
			qParts = append(qParts, p.Text)
		}
		if p.FunctionResponse != nil {
			if out, ok := p.FunctionResponse.Response["output"].(string); ok {
				results = append(results, out)
			} else {
				raw, _ := json.Marshal(p.FunctionResponse.Response)
				results = append(results, string(raw))
			}
		}
	}
	question := strings.Join(qParts, "\n")
	if simulate(w, modelName, question, geminiError) {
		return
	}

	var toolNames []string
	for _, t := range req.Tools {
		for _, decl := range t.FunctionDeclarations {
			toolNames = append(toolNames, decl.Name)
		}
	}

	answer := answerTo(question, results)
	parts := []object{{"thought": true, "text": ""}}
	if strings.Contains(question, "[도구]") && len(toolNames) > 0 {
		answer = ""
		for i, name := range toolNames {
			parts = append(parts, object{
				"functionCall": object{
					"id":   fmt.Sprintf("call_fake_gemini_%d", i+1),
					"name": name,
					"args": json.RawMessage(strings.Join(toolArguments(question), "")),
				},
			})
		}
	} else {
		parts = append(parts, object{"text": answer})
	}

	input, output := tokens(question), tokens(answer)+10*(len(parts)-1)
	usageMeta := object{
		"promptTokenCount":     input,
		"candidatesTokenCount": output,
		"totalTokenCount":      input + output,
	}

	if !stream {
		writeJSON(w, http.StatusOK, object{
			"responseId":   "resp-fake-gemini",
			"modelVersion": modelName,
			"candidates": []object{{
				"content":      object{"role": "model", "parts": parts},
				"finishReason": "STOP",
			}},
			"usageMetadata": usageMeta,
		})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	writeEvent(w, "", object{
		"responseId":   "resp-fake-gemini",
		"modelVersion": modelName,
		"candidates": []object{{
			"content": object{"role": "model", "parts": []object{{"thought": true, "text": ""}}},
		}},
	})
	if strings.Contains(question, "[도구]") && len(toolNames) > 0 {
		writeEvent(w, "", object{
			"responseId":   "resp-fake-gemini",
			"modelVersion": modelName,
			"candidates": []object{{
				"content":      object{"role": "model", "parts": parts[1:]},
				"finishReason": "STOP",
			}},
			"usageMetadata": usageMeta,
		})
		return
	}

	streamWords(r, question, answer, func(word string) {
		writeEvent(w, "", object{
			"responseId":   "resp-fake-gemini",
			"modelVersion": modelName,
			"candidates": []object{{
				"content": object{"role": "model", "parts": []object{{"text": word}}},
			}},
		})
	})
	writeEvent(w, "", object{
		"responseId":   "resp-fake-gemini",
		"modelVersion": modelName,
		"candidates": []object{{
			"content":      object{"role": "model", "parts": []object{}},
			"finishReason": "STOP",
		}},
		"usageMetadata": usageMeta,
	})
}

func geminiError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, object{
		"error": object{
			"code":    status,
			"message": message,
			"status":  http.StatusText(status),
		},
	})
}
