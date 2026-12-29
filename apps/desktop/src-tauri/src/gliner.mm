// Pin's fixed, offline GLiNER Multi PII v1 adapter. No paths or labels come from the webview.
#import <Foundation/Foundation.h>
#include <onnxruntime_cxx_api.h>
#include <algorithm>
#include <cmath>
#include <vector>
#include <array>
#include <stdexcept>

namespace {
using IDs = std::vector<int64_t>;
constexpr int width = 12, classes = 13;
struct Hit { uint32_t start, end, kind; float score; };

// SentencePiece unigram Viterbi search, with UTF-16 boundaries matching the webview.
class Tokenizer {
    NSDictionary<NSString *, NSNumber *> *table;
    std::vector<double> scores;
    size_t maxWidth = 0;
public:
    explicit Tokenizer(NSString *path) {
        NSData *bytes = [NSData dataWithContentsOfFile:path];
        if (!bytes) throw std::runtime_error("tokenizer");
        NSArray *vocab = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil][@"model"][@"vocab"];
        if (!vocab.count) throw std::runtime_error("vocabulary");
        NSMutableDictionary *index = [NSMutableDictionary dictionaryWithCapacity:vocab.count];
        for (NSArray *pair in vocab) {
            NSString *key = pair[0];
            index[key] = @(scores.size());
            scores.push_back([pair[1] doubleValue]);
            maxWidth = std::max(maxWidth, size_t(key.length));
        }
        table = index;
    }

    IDs encode(NSString *word) const {
        NSString *s = [@"▁" stringByAppendingString:word.precomposedStringWithCompatibilityMapping];
        const size_t n = s.length;
        std::vector<double> best(n+1, -INFINITY);
        std::vector<size_t> prev(n+1);
        IDs ids(n+1, 3);
        best[0] = 0;
        for (size_t i=0; i<n; i++) {
            if (!std::isfinite(best[i])) continue;
            const size_t next = i + (CFStringIsSurrogateHighCharacter([s characterAtIndex:i]) ? 2 : 1);
            for (size_t j=next; j<=std::min(n,i+maxWidth); j++) {
                if (CFStringIsSurrogateHighCharacter([s characterAtIndex:j-1])) continue;
                NSNumber *token = table[[s substringWithRange:NSMakeRange(i,j-i)]];
                if (!token && j != next) continue;
                const auto score = best[i] + (token ? scores[token.unsignedIntegerValue] : -100);
                if (score > best[j]) {
                    best[j] = score;
                    prev[j] = i;
                    ids[j] = token ? token.longLongValue : 3;
                }
            }
        }
        IDs result;
        for (size_t i=n; i; i=prev[i]) result.push_back(ids[i]);
        std::reverse(result.begin(),result.end());
        return result;
    }
};

class Detector {
    Ort::Env env{ORT_LOGGING_LEVEL_FATAL,"Pin"};
    Ort::Session session{nullptr};
    Tokenizer tokenizer;
    IDs prompt{1};
    NSRegularExpression *words;
public:
    Detector(NSString *dir) : tokenizer([dir stringByAppendingPathComponent:@"tokenizer.json"]) {
        env.DisableTelemetryEvents();
        Ort::SessionOptions options;
        options.SetIntraOpNumThreads(3);
        options.AddConfigEntry("session.intra_op.allow_spinning","0");
        session = Ort::Session(env, [dir stringByAppendingPathComponent:@"model_q4.onnx"].fileSystemRepresentation, options);
        // Keep the entire learned prompt stable even if the workspace only selects names.
        for (NSString *label in @[@"person",@"organization",@"email",@"phone number",@"address",@"date",
             @"bank account",@"credit card",@"ID number",@"URL",@"IP address",@"money",@"password"]) {
            prompt.push_back(250103);
            for (NSString *part in [label componentsSeparatedByString:@" "]) {
                const auto pieces = tokenizer.encode(part);
                prompt.insert(prompt.end(),pieces.begin(),pieces.end());
            }
        }
        prompt.push_back(250104);
        words = [NSRegularExpression regularExpressionWithPattern:@"[\\p{L}\\p{N}_]+(?:[-_][\\p{L}\\p{N}_]+)*|[^\\p{L}\\p{N}_\\s]" options:0 error:nil];
        if (!words) throw std::runtime_error("words");
    }

    size_t detect(NSString *text, Hit *out, size_t capacity) {
        auto matches = [words matchesInString:text options:0 range:NSMakeRange(0,text.length)];
        size_t used=0, start=0;
        while (start < matches.count) {
            @autoreleasepool {
                IDs ids=prompt, mask(ids.size(),0);
                std::vector<NSRange> ranges;
                for (size_t i=start; i<matches.count && ranges.size()<200; i++) {
                    const auto range = matches[i].range;
                    if (range.length>500) throw std::runtime_error("oversize");
                    auto tokens = tokenizer.encode([text substringWithRange:range]);
                    if (ids.size()+tokens.size()>480) break;
                    ranges.push_back(range);
                    mask.push_back(ranges.size());
                    mask.insert(mask.end(),tokens.size()-1,0);
                    ids.insert(ids.end(),tokens.begin(),tokens.end());
                }
                if (ranges.empty()) throw std::runtime_error("oversize");
                ids.push_back(2);
                mask.push_back(0);
                used += infer(ids,mask,ranges,out+used,capacity-used);
                if (start+ranges.size()==matches.count) break;
                start += ranges.size()>16 ? ranges.size()-16 : 1;
            }
        }
        return used;
    }
private:
    size_t infer(IDs &ids, IDs &mask, const std::vector<NSRange> &ranges, Hit *out, size_t capacity) {
        const int64_t n=ranges.size(), count=n*width, length=ids.size();
        IDs attention(length,1), indices(count*2,0), lengths{n};
        std::array<bool,200*width> valid{};
        for (int i=0;i<count;i++) {
            const int a=i/width, b=a+i%width;
            if (b<n) {
                valid[i]=true;
                indices[2*i]=a;
                indices[2*i+1]=b;
            }
        }
        auto memory=Ort::MemoryInfo::CreateCpu(OrtArenaAllocator,OrtMemTypeDefault);
        auto tensor = [&](IDs &data, IDs shape) {
            return Ort::Value::CreateTensor<int64_t>(memory,data.data(),data.size(),shape.data(),shape.size());
        };
        const int64_t dims[]={1,count};
        Ort::Value inputs[]={tensor(ids,{1,length}),tensor(attention,{1,length}),tensor(mask,{1,length}),
            tensor(lengths,{1,1}),tensor(indices,{1,count,2}),Ort::Value::CreateTensor<bool>(memory,valid.data(),count,dims,2)};
        const char *names[]={"input_ids","attention_mask","words_mask","text_lengths","span_idx","span_mask"};
        const char *output="logits";
        auto result=session.Run(Ort::RunOptions{nullptr},names,inputs,6,&output,1);
        auto info=result[0].GetTensorTypeAndShapeInfo();
        if (info.GetElementType()!=ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT || info.GetElementCount()!=size_t(count*classes))
            throw std::runtime_error("shape");
        const auto scores=result[0].GetTensorData<float>();
        size_t used=0;
        for (int i=0;i<count;i++) {
            if (!valid[i]) continue;
            const auto first=ranges[indices[2*i]], last=ranges[indices[2*i+1]];
            // Keep overlapping candidates; the shared engine applies the administrator's threshold and union.
            for (int k=0;k<5;k++) {
                const auto logit=scores[i*classes+k];
                if (!std::isfinite(logit)) throw std::runtime_error("score");
                const float score=1.f/(1.f+std::exp(-logit));
                if (score<0.1f) continue;
                if (used==capacity) throw std::runtime_error("limit");
                out[used++]={uint32_t(first.location),uint32_t(NSMaxRange(last)),uint32_t(k),score};
            }
        }
        return used;
    }
};
}

extern "C" int pin_gliner(const char *directory, const uint8_t *bytes, size_t size, Hit *out, size_t capacity) {
    @autoreleasepool {
        @try {
            try {
                static Detector detector([NSString stringWithUTF8String:directory]);
                NSString *text=[[NSString alloc] initWithBytes:bytes length:size encoding:NSUTF8StringEncoding];
                if (text) return int(detector.detect(text,out,capacity));
            } catch (...) { return -1; }
        } @catch (NSException *) { return -1; }
        return -1;
    }
}
