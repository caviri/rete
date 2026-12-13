---
id: routelite-demo
title: "RouteLite: Cheap Token Routing for Mixture-of-Experts Inference"
authors:
- Ada Example | Example Institute of Technology
- Ben Sample | Sample University
licence: CC BY 4.0
year: 2026
venue: Invented for the document2claims example (not a real paper)
---

## Abstract

Mixture-of-experts (MoE) language models route every token to a few experts, and the router's top-$k$ selection
costs up to 9% of decode time on small batches. We propose RouteLite, a router that reuses the previous layer's
expert choice when the token's hidden state barely changed. On MMLU with Mixtral-8x7B, RouteLite keeps accuracy at
70.4% while cutting router time by 41% [@shazeer2017].

## 1 Introduction

Sparse MoE layers [@shazeer2017] scale model capacity without scaling compute per token. Their router, however, runs a
softmax over all experts for every token at every layer, which dominates latency when the batch is small.

Earlier work balances expert load with auxiliary losses [@fedus2022] but leaves the router itself untouched. We
observe that consecutive layers pick the same experts for 63% of tokens.

## 2 Method

RouteLite keeps the router of the first MoE layer and, at each later layer, compares the token's hidden state $h_l$
with the one $h_{l-1}$ that was routed.

$$ \lVert h_l - h_{l-1} \rVert_2 \le \tau \lVert h_{l-1} \rVert_2 \tag{1} $$

When Equation 1 holds, the token reuses the previous layer's experts; otherwise the full router runs.

**Proposition 1.** If the router is $L$-Lipschitz and Equation 1 holds with $\tau < \delta / L$, where $\delta$ is the
top-$k$ logit margin, the reused experts equal the full router's choice.

## 3 Experiments

We evaluate on MMLU and GSM8K with Mixtral-8x7B on one NVIDIA H100, batch size 1, and set $\tau = 0.05$.

Table 1: Accuracy and router time on Mixtral-8x7B.

| Method | MMLU acc. (%) | GSM8K acc. (%) | Router time (ms/token) |
|---|---|---|---|
| Full router | 70.6 | 58.2 | 0.29 |
| RouteLite | 70.4 | 57.9 | 0.17 |

Figure 1: Fraction of tokens that reuse experts at each layer; reuse stays above 55% after layer 4.

RouteLite loses 0.2 points of MMLU accuracy and cuts router time from 0.29 to 0.17 ms per token.

## 4 Conclusion

RouteLite may not help large batches, where the router is a small share of decode time. Learning $\tau$ per layer is
future work.

## References

[shazeer2017] N. Shazeer et al. "Outrageously Large Neural Networks: The Sparsely-Gated Mixture-of-Experts Layer". ICLR, 2017. arXiv:1701.06538
[fedus2022] W. Fedus, B. Zoph, N. Shazeer. "Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity". JMLR, 2022. arXiv:2101.03961
